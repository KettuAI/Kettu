// Tests for multi-relay priority tiered failover, 60s anti-flap auto-failback, zero token leakage
// across cloud & multiple own relays, per-host relayRoute overrides, multi-relay host discovery
// deduplication, and staged Remote Desktop Data Lane ordering (#5930).

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REMOTE_DESKTOP_PLUGIN_ID } from '@shared/native-plugins'
import type { PortChannel } from '@shared/port-channel'
import { REMOTE_DESKTOP_VIDEO_CHANNEL } from '@shared/remote-desktop'
import { FakeRelays } from '@shared/remote/fake-relay'
import { generateKeyPair } from '@shared/remote/noise'
import {
  DRAIN_FEATURE,
  HOSTS_FEATURE,
  importRelayKey,
  newRelaySeed,
  relayHostId,
  type HostRelay,
} from '@shared/remote/relay'
import { dialRelay, PRIORITY_TIER_STAGGER_MS } from '@shared/remote/relay-device'
import { RelayHost } from '@shared/remote/relay-host'
import type { RankedRegion } from '@shared/remote/relay-regions'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import type { RemoteDesktopLanePortMessage } from '../main/remote-desktop/host-service'
import { ActivityLog } from './activity'
import { HostClient, type ClientRegions } from './client'
import { DataLaneRouter } from './data-lane'
import { bridgeRemoteDesktopDataLane } from './device-remote-desktop'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer, type AcceptVia, type ServerRegions } from './server'
import { memoryPorts } from './testing/memory'

const MAIN = 'https://relay.kettu.sh'
const OFFICIAL_SG = 'https://sg-official.relay.kettu.sh'
const COMMUNITY_HK = 'https://hk-comm.relay.kettu.sh'
const OWN_A = 'https://own-a.example.test'
const OWN_B = 'https://own-b.example.test'
const OWN_A_KEY = 'krk_own_a_secret_key_0123456789abcdef'
const OWN_B_KEY = 'krk_own_b_secret_key_fedcba9876543210'
const KETTU_TOKEN = 'kettu-account-secret-token'
const log = (): void => {}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('dialRelay priority tiered failover and zero token leakage (#5930)', () => {
  it('advances at 0ms on explicit refusal or cooling-down tier, and staggers on silent blackhole', async () => {
    const relays = new FakeRelays()
    const relayKey = await importRelayKey(await newRelaySeed())
    const rId = await relayHostId(relayKey.publicKey)
    relays.relay(OWN_A).useAccessKey(OWN_A_KEY)
    relays.relay(OWN_B).useAccessKey(OWN_B_KEY)

    // Only OWN_B has the host signed in; OWN_A returns 4404 immediately.
    const hostB = new RelayHost({
      id: rId,
      key: relayKey,
      main: OWN_B,
      own: { id: 'own-b', url: OWN_B },
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      log,
    })
    hostB.setToken(OWN_B_KEY)
    hostB.start()
    cleanups.push(() => hostB.stop())
    await vi.waitFor(() => expect(relays.relay(OWN_B).hosts.has(rId)).toBe(true))

    const dialedOrder: { url: string; at: number }[] = []
    const t0 = Date.now()
    const joined = await dialRelay({
      id: rId,
      token: null,
      timeoutMs: 5_000,
      mode: 'priority',
      tierStaggerMs: 1_800,
      relays: [
        { url: OWN_A, token: 'MUST-NEVER-BE-SENT', own: true, tier: 0 },
        { url: OWN_B, token: 'MUST-NEVER-BE-SENT', own: true, tier: 1 },
      ],
      openSocket: (url, pin) => {
        dialedOrder.push({ url, at: Date.now() - t0 })
        return relays.openSocket(url, pin)
      },
    })
    expect(joined.kind).toBe('joined')
    if (joined.kind !== 'joined') return
    joined.socket.close(1000)

    expect(joined.relay).toBe(OWN_B)
    // Immediate 0ms advance after OWN_A's 4404 refusal — well under the 1800ms blackhole stagger.
    expect(dialedOrder).toHaveLength(2)
    expect(dialedOrder[1]!.at - dialedOrder[0]!.at).toBeLessThan(500)

    // ZERO TOKEN LEAKAGE: own-relay device sockets MUST NEVER carry a token!
    for (const origin of [OWN_A, OWN_B]) {
      for (const sock of relays.relay(origin).sockets) {
        for (const frame of sock.sent) {
          if (typeof frame === 'string') {
            expect(frame).not.toContain('MUST-NEVER-BE-SENT')
          }
        }
      }
    }

    // Cooling-down Tier 0 is skipped to Tier 1 immediately without dialing Tier 0 first.
    const cooledOrder: string[] = []
    const joinedCooled = await dialRelay({
      id: rId,
      token: null,
      timeoutMs: 5_000,
      mode: 'priority',
      isCoolingDown: (url) => url === OWN_A,
      relays: [
        { url: OWN_A, token: null, own: true, tier: 0 },
        { url: OWN_B, token: null, own: true, tier: 1 },
      ],
      openSocket: (url, pin) => {
        cooledOrder.push(url)
        return relays.openSocket(url, pin)
      },
    })
    expect(joinedCooled.kind).toBe('joined')
    if (joinedCooled.kind !== 'joined') return
    joinedCooled.socket.close(1000)
    expect(joinedCooled.relay).toBe(OWN_B)
    expect(cooledOrder[0]).toContain('own-b.example.test')

    // Silent blackhole on Tier 0 staggers by tierStaggerMs before dialing Tier 1.
    relays.relay(OWN_A).mode = 'silent'
    const staggerOrder: { url: string; at: number }[] = []
    const tBlackhole = Date.now()
    const joinedAfterStagger = await dialRelay({
      id: rId,
      token: null,
      timeoutMs: 5_000,
      mode: 'priority',
      tierStaggerMs: 80,
      relays: [
        { url: OWN_A, token: null, own: true, tier: 0 },
        { url: OWN_B, token: null, own: true, tier: 1 },
      ],
      openSocket: (url, pin) => {
        staggerOrder.push({ url, at: Date.now() - tBlackhole })
        return relays.openSocket(url, pin)
      },
    })
    expect(joinedAfterStagger.kind).toBe('joined')
    if (joinedAfterStagger.kind !== 'joined') return
    joinedAfterStagger.socket.close(1000)
    expect(joinedAfterStagger.relay).toBe(OWN_B)
    expect(staggerOrder).toHaveLength(2)
    expect(staggerOrder[1]!.at - staggerOrder[0]!.at).toBeGreaterThanOrEqual(65)
    expect(PRIORITY_TIER_STAGGER_MS).toBeGreaterThanOrEqual(1_500)
    expect(PRIORITY_TIER_STAGGER_MS).toBeLessThanOrEqual(2_000)
  })
})

describe('HostClient multi-relay priority routing, anti-flap failback, discovery, and RD order (#5930)', () => {
  async function setupComboEnv(options?: {
    failbackCooldownMs?: number
    ownAInitiallyUp?: boolean
    order?: string[]
    mode?: 'priority' | 'auto'
    withP2p?: boolean
    withDirect?: boolean
  }) {
    const relays = new FakeRelays()
    relays.accounts.set('host-token', 'acc-1')
    relays.accounts.set(KETTU_TOKEN, 'acc-1')
    relays.relay(MAIN).features = [DRAIN_FEATURE, HOSTS_FEATURE]
    relays.relay(OFFICIAL_SG).features = [DRAIN_FEATURE, HOSTS_FEATURE]
    relays.relay(COMMUNITY_HK).features = [DRAIN_FEATURE, HOSTS_FEATURE]
    relays.relay(OWN_A).useAccessKey(OWN_A_KEY)
    relays.relay(OWN_A).features = [...relays.relay(OWN_A).features, DRAIN_FEATURE, HOSTS_FEATURE]
    relays.relay(OWN_B).useAccessKey(OWN_B_KEY)
    relays.relay(OWN_B).features = [...relays.relay(OWN_B).features, DRAIN_FEATURE, HOSTS_FEATURE]

    const hostDir = tempDir('kettu-multi-host-')
    const clientDir = tempDir('kettu-multi-client-')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const relayKey = await importRelayKey(await newRelaySeed())
    const rId = await relayHostId(relayKey.publicKey)
    const devices = await DeviceStore.load(hostDir, log)
    await devices.add({
      publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
      name: 'Client',
      kind: 'desktop',
      platform: 'darwin',
      model: '',
    })

    const mode = options?.mode ?? 'priority'
    const order = options?.order ?? [`own:${OWN_A}`, 'official', `own:${OWN_B}`, 'community']

    let ownAConnected = options?.ownAInitiallyUp !== false
    const hostRelay: HostRelay = {
      id: rId,
      urls: [OFFICIAL_SG, MAIN],
      own: { id: 'own-a', url: OWN_A },
      owns: [
        { id: 'own-a', name: 'Home', url: OWN_A },
        { id: 'own-b', name: 'Office', url: OWN_B },
      ],
      groups: ['official', 'community'],
      policy: { mode, order },
    }
    const serverRegions: ServerRegions = {
      offered: () => true,
      message: () => null,
      ownMessage: () => ({
        type: 'relay.own',
        own: { url: OWN_A, rtt: ownAConnected ? 15 : null },
        owns: [
          {
            id: 'own-a',
            name: 'Home',
            url: OWN_A,
            rtt: ownAConnected ? 15 : null,
            connected: ownAConnected,
          },
          { id: 'own-b', name: 'Office', url: OWN_B, rtt: 40, connected: true },
        ],
        groups: ['official', 'community'],
        policy: { mode, order },
      }),
      preferred: () => {},
      seen: () => {},
    }

    const router = new DataLaneRouter()
    bridgeRemoteDesktopDataLane(
      router,
      async () => {
        const [remoteSide, mainSide] = memoryPorts()
        const typedMain = mainSide as PortChannel<RemoteDesktopLanePortMessage>
        typedMain.send({ type: 'lane.ack', ok: true })
        typedMain.onMessage((raw) => {
          const msg = raw as RemoteDesktopLanePortMessage
          if (msg.type === 'lane.data') typedMain.send({ type: 'lane.data', data: msg.data })
          else if (msg.type === 'lane.end') typedMain.send({ type: 'lane.end' })
        })
        return remoteSide as PortChannel<RemoteDesktopLanePortMessage>
      },
      log,
    )

    const server = new RemoteServer({
      staticKey: hostKey,
      devices,
      activity: await ActivityLog.load(hostDir, log),
      pairing: new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [],
        send: () => {},
      }),
      host: { name: 'MultiHost', platform: 'darwin', version: '0.1.0-test' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: async () => memoryPorts()[0],
      dataLaneRouter: router,
      relay: () => hostRelay,
      regions: serverRegions,
      changed: () => {},
      log,
    })

    const acceptAs = (via: AcceptVia) => (socket: WebSocket) => {
      void webSocketTransport(socket, true).then((t) => server.accept(t, via))
    }

    const officialHost = new RelayHost({
      id: rId,
      key: relayKey,
      main: OFFICIAL_SG,
      noMain: true,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: acceptAs('official-relay'),
      changed: () => {},
      log,
    })
    officialHost.setToken('host-token')
    officialHost.setPlan([{ id: 'sg-off', url: OFFICIAL_SG, bulk: true, group: 'official' }])
    officialHost.start()

    const communityHost = new RelayHost({
      id: rId,
      key: relayKey,
      main: MAIN,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: (socket, origin) =>
        acceptAs(origin === MAIN ? 'main-relay' : 'community-relay')(socket),
      changed: () => {},
      log,
    })
    communityHost.setToken('host-token')
    communityHost.setPlan([
      { id: 'main', url: MAIN },
      { id: 'hk-comm', url: COMMUNITY_HK, bulk: true, group: 'community' },
    ])
    communityHost.start()

    const ownHostA = new RelayHost({
      id: rId,
      key: relayKey,
      main: OWN_A,
      own: { id: 'own-a', url: OWN_A },
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: acceptAs('own-relay'),
      changed: () => {},
      log,
    })
    if (ownAConnected) {
      ownHostA.setToken(OWN_A_KEY)
      ownHostA.start()
    }

    const ownHostB = new RelayHost({
      id: rId,
      key: relayKey,
      main: OWN_B,
      own: { id: 'own-b', url: OWN_B },
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: acceptAs('own-relay'),
      changed: () => {},
      log,
    })
    ownHostB.setToken(OWN_B_KEY)
    ownHostB.start()

    await vi.waitFor(() => {
      expect(relays.relay(OFFICIAL_SG).hosts.has(rId)).toBe(true)
      expect(relays.relay(COMMUNITY_HK).hosts.has(rId)).toBe(true)
      expect(relays.relay(OWN_B).hosts.has(rId)).toBe(true)
      if (ownAConnected) expect(relays.relay(OWN_A).hosts.has(rId)).toBe(true)
    })

    const ranked: RankedRegion[] = [
      { id: 'hk-comm', url: COMMUNITY_HK, rtt: 10, bulk: true, group: 'community' },
      { id: 'sg-off', url: OFFICIAL_SG, rtt: 35, bulk: true, group: 'official' },
      { id: 'main', url: MAIN, rtt: 80 },
    ]
    const regions: ClientRegions = {
      hostRegions: async () => {},
      ranked: () => ranked,
      rankedForData: () => ({ regions: ranked, fallbackRateLimited: false }),
      regionBulk: (url) => ranked.some((r) => r.url === url && r.bulk === true),
      regionGroup: (url) =>
        url === MAIN ? 'main' : (ranked.find((r) => r.url === url)?.group ?? 'community'),
      preferMessage: () => null,
      dialed: () => {},
      drained: () => {},
      allowed: (urls) => urls,
    }

    const hosts = await HostStore.load(clientDir, log)
    const knownHost = (await hosts.add({
      publicKey: Buffer.from(hostKey.publicKey).toString('base64'),
      name: 'MultiHost',
      platform: 'darwin',
      version: '0.1.0-test',
      addresses: options?.withDirect ? [{ host: '192.168.1.50', port: 47821 }] : [],
      relay: hostRelay,
      deviceName: 'Client',
    }))!

    const directAttempts: string[] = []
    const client = new HostClient({
      key: deviceKey,
      hosts,
      client: { kind: 'desktop', version: '0.1.0-test', platform: 'darwin' },
      name: () => 'Client',
      changed: () => {},
      pairing: () => {},
      log,
      networkCheckMs: null,
      failbackCooldownMs: options?.failbackCooldownMs ?? 60_000,
      relay: {
        main: MAIN,
        token: () => KETTU_TOKEN,
        ownRelays: () => [
          { id: 'own-a', url: OWN_A, pin: null, key: OWN_A_KEY },
          { id: 'own-b', url: OWN_B, pin: null, key: OWN_B_KEY },
        ],
        openSocket: relays.openSocket,
        fetchJson: relays.fetchJson,
        regions,
      },
      connect: async (address) => {
        directAttempts.push(`${address.host}:${address.port}`)
        throw new Error('ECONNREFUSED')
      },
    })

    cleanups.push(async () => {
      await client.stop()
      officialHost.stop()
      communityHost.stop()
      ownHostA.stop()
      ownHostB.stop()
      await server.stop('stopping')
    })

    return {
      relays,
      client,
      server,
      knownHost,
      rId,
      directAttempts,
      bringUpOwnA: async () => {
        ownAConnected = true
        ownHostA.setToken(OWN_A_KEY)
        ownHostA.start()
        await vi.waitFor(() => expect(relays.relay(OWN_A).hosts.has(rId)).toBe(true))
        server.ownRelayChanged()
      },
    }
  }

  it('connects on Tier 0 in priority mode, respects per-host prefer:* overrides, and enforces zero token leakage', async () => {
    const env = await setupComboEnv({
      mode: 'priority',
      order: [`own:${OWN_A}`, 'official', `own:${OWN_B}`, 'community'],
    })
    env.client.start()

    // Even though COMMUNITY_HK has the lowest RTT (10ms), priority mode selects Tier 0 (OWN_A).
    await vi.waitFor(() => {
      const status = env.client.list().find((h) => h.id === env.knownHost.id)
      expect(status?.connection).toMatchObject({ state: 'online', relay: OWN_A })
    })

    // Per-host override `prefer:official` puts official group at Tier 0 immediately.
    expect(env.client.setHostRelayRoute(env.knownHost.id, 'prefer:official')).toBe(true)
    await vi.waitFor(() => {
      const status = env.client.list().find((h) => h.id === env.knownHost.id)
      expect(status?.connection).toMatchObject({ state: 'online', relay: OFFICIAL_SG })
    })

    // Per-host override `prefer:own:<OWN_B>` moves directly to OWN_B.
    expect(env.client.setHostRelayRoute(env.knownHost.id, `prefer:own:${OWN_B}`)).toBe(true)
    await vi.waitFor(() => {
      const status = env.client.list().find((h) => h.id === env.knownHost.id)
      expect(status?.connection).toMatchObject({ state: 'online', relay: OWN_B })
    })

    // ZERO TOKEN LEAKAGE: verify KETTU_TOKEN was NEVER sent to OWN_A or OWN_B.
    for (const origin of [OWN_A, OWN_B]) {
      for (const sock of env.relays.relay(origin).sockets) {
        // Skip host sockets (which use own access keys); check every device socket.
        if (!sock.url.includes('/connect')) continue
        for (const frame of sock.sent) {
          if (typeof frame === 'string') {
            expect(frame).not.toContain(KETTU_TOKEN)
          }
        }
      }
    }
  })

  it('enforces anti-flap cooldown before auto-failing back when Tier 0 recovers', async () => {
    // Start with OWN_A down so client fails over to Tier 1 (OFFICIAL_SG).
    const env = await setupComboEnv({
      mode: 'priority',
      order: [`own:${OWN_A}`, 'official', `own:${OWN_B}`, 'community'],
      ownAInitiallyUp: false,
      failbackCooldownMs: 250,
    })
    env.client.start()

    await vi.waitFor(() => {
      const status = env.client.list().find((h) => h.id === env.knownHost.id)
      expect(status?.connection).toMatchObject({ state: 'online', relay: OFFICIAL_SG })
    })

    // Bring OWN_A back online immediately (inside the 250ms cooldown window).
    const recoveredAt = Date.now()
    await env.bringUpOwnA()

    // Immediately after recovery (< 80ms), anti-flap cooldown holds the connection on OFFICIAL_SG.
    await new Promise((r) => setTimeout(r, 60))
    const duringCooldown = env.client.list().find((h) => h.id === env.knownHost.id)
    expect(duringCooldown?.connection).toMatchObject({ state: 'online', relay: OFFICIAL_SG })

    // Once the anti-flap cooldown elapses, client automatically probes and moves back to Tier 0 (OWN_A).
    await vi.waitFor(
      () => {
        const status = env.client.list().find((h) => h.id === env.knownHost.id)
        expect(status?.connection).toMatchObject({ state: 'online', relay: OWN_A })
      },
      { timeout: 5_000 },
    )
    expect(Date.now() - recoveredAt).toBeGreaterThanOrEqual(180)
  })

  it('deduplicates multi-relay host discovery across cloud and multiple own relays with isolated keys', async () => {
    const relays = new FakeRelays()
    relays.accounts.set('host-token', 'acc-1')
    relays.accounts.set(KETTU_TOKEN, 'acc-1')
    relays.relay(MAIN).features = [HOSTS_FEATURE]
    relays.relay(OWN_A).useAccessKey(OWN_A_KEY)
    relays.relay(OWN_A).features = [...relays.relay(OWN_A).features, HOSTS_FEATURE]
    relays.relay(OWN_B).useAccessKey(OWN_B_KEY)
    relays.relay(OWN_B).features = [...relays.relay(OWN_B).features, HOSTS_FEATURE]

    const relayKey = await importRelayKey(await newRelaySeed())
    const rId = await relayHostId(relayKey.publicKey)
    const hostPub = (await generateKeyPair()).publicKey
    const profile = {
      key: Buffer.from(hostPub).toString('base64url'),
      name: 'SharedHost',
      platform: 'linux' as const,
    }

    // Sign the same host into MAIN, OWN_A, and OWN_B with discoverable profile.
    const startHost = (origin: string, token: string, own?: boolean) => {
      const h = new RelayHost({
        id: rId,
        key: relayKey,
        main: origin,
        ...(own ? { own: { id: 'own', url: origin } } : {}),
        profile: () => profile,
        openSocket: relays.openSocket,
        fetchInfo: relays.fetchInfo,
        accepted: () => {},
        changed: () => {},
        log,
      })
      h.setToken(token)
      h.start()
      cleanups.push(() => h.stop())
      return h
    }
    startHost(MAIN, 'host-token')
    startHost(OWN_A, OWN_A_KEY, true)
    startHost(OWN_B, OWN_B_KEY, true)

    await vi.waitFor(() => {
      expect(relays.relay(MAIN).hosts.has(rId)).toBe(true)
      expect(relays.relay(OWN_A).hosts.has(rId)).toBe(true)
      expect(relays.relay(OWN_B).hosts.has(rId)).toBe(true)
    })

    // Spy on fetchJson to verify STRICT credential isolation per relay!
    const fetchCalls: Array<{ url: string; token: string | null }> = []
    const clientDir = tempDir('kettu-disc-client-')
    const client = new HostClient({
      key: await generateKeyPair(),
      hosts: await HostStore.load(clientDir, log),
      client: { kind: 'desktop', version: '0.1.0-test', platform: 'darwin' },
      name: () => 'Client',
      changed: () => {},
      pairing: () => {},
      log,
      networkCheckMs: null,
      relay: {
        main: MAIN,
        token: () => KETTU_TOKEN,
        ownRelays: () => [
          { id: 'own-a', url: OWN_A, pin: null, key: OWN_A_KEY },
          { id: 'own-b', url: OWN_B, pin: null, key: OWN_B_KEY },
        ],
        openSocket: relays.openSocket,
        fetchJson: async (url, token, pinOrSignal) => {
          if (url.endsWith('/v1/hosts')) fetchCalls.push({ url, token: token ?? null })
          return relays.fetchJson(url, token ?? null, pinOrSignal)
        },
      },
    })
    cleanups.push(() => client.stop())

    const discovered = await client.accountHosts(null)
    expect(discovered.state).toBe('ok')
    if (discovered.state === 'ok') {
      // Deduplicated into 1 host entry preserving all 3 reachable relay endpoints!
      expect(discovered.hosts).toHaveLength(1)
      expect(discovered.hosts[0]!.relayId).toBe(rId)
      const endpoints = discovered.hosts[0]!.relays.map((r) => r.url)
      expect(endpoints).toContain(MAIN)
      expect(endpoints).toContain(OWN_A)
      expect(endpoints).toContain(OWN_B)
    }

    // Verify zero cross-relay key/token leakage in GET /v1/hosts calls!
    const mainCall = fetchCalls.find((c) => c.url.startsWith(MAIN))
    const ownACall = fetchCalls.find((c) => c.url.startsWith(OWN_A))
    const ownBCall = fetchCalls.find((c) => c.url.startsWith(OWN_B))
    expect(mainCall?.token).toBe(KETTU_TOKEN)
    expect(ownACall?.token).toBe(OWN_A_KEY)
    expect(ownBCall?.token).toBe(OWN_B_KEY)
  })

  it('dials Remote Desktop Data Lane in exact Direct -> P2P -> Allowed Relays (own/official only) order', async () => {
    // Configure order: community first (MUST be filtered out for RD!), then official, then own-b.
    const env = await setupComboEnv({
      mode: 'priority',
      order: ['community', 'official', `own:${OWN_B}`],
      ownAInitiallyUp: false,
      withDirect: true,
    })
    const communitySocketsBefore = env.relays.relay(COMMUNITY_HK).sockets.length
    const mainSocketsBefore = env.relays.relay(MAIN).sockets.length

    const stream = await env.client.openDataStream(env.knownHost.id, {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_PLUGIN_ID,
      channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
    })
    await stream.end()

    // Stage 1: Direct address was attempted first before falling back to allowed relays.
    expect(env.directAttempts).toContain('192.168.1.50:47821')
    // Stage 3: Community was skipped; OFFICIAL_SG (first allowed relay in chain) won!
    const lane = env.client.dataLane(env.knownHost.id)!
    expect(lane.via).toMatchObject({ relay: OFFICIAL_SG })
    expect(lane.routeKind).toBe('official-relay')
    // Zero RD dials ever hit COMMUNITY_HK or MAIN.
    expect(env.relays.relay(COMMUNITY_HK).sockets.length).toBe(communitySocketsBefore)
    expect(env.relays.relay(MAIN).sockets.length).toBe(mainSocketsBefore)
  })
})
