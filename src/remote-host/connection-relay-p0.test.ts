// End-to-end tests for P0 connection and relay fixes: v4 dual-relay pairing when signed out,
// pairing dial race with verified pinned regional IP nodes, discovery over pinned regional nodes,
// and same-account offline relay auto-heal.

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FakeRelays } from '@shared/remote/fake-relay'
import type { HostPairingState } from '@shared/remote/hosts'
import { generateKeyPair } from '@shared/remote/noise'
import {
  DUAL_RELAY_PAIRING_VERSION,
  MULTI_RELAY_PAIRING_VERSION,
  PAIRING_VERSION,
  decodePairing,
  encodePairing,
  type PairingPayload,
} from '@shared/remote/pairing'
import {
  HOSTS_FEATURE,
  hostProfile,
  importRelayKey,
  isOwnRelay,
  newRelaySeed,
  relayHostId,
  type HostRelay,
} from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import vectors from '@shared/remote/relay-vectors.json'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import { ActivityLog } from './activity'
import { HostClient, type ClientRegions } from './client'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { buildHostRelayPayload } from './start'
import { memoryPorts } from './testing/memory'

const MAIN = vectors.regions.main
const SH = 'https://203.0.113.7:7443'
const HK = 'https://hk-1.relay.kettu.sh'
const SH_PIN = vectors.regions.list.regions[1]!.pin!
const OWN = 'https://203.0.113.99:8443'
const OWN_PIN = vectors.ownRelay.pairing.relay.pin
const OWN_ACCESS_KEY = 'krk_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'
const POLL = { timeout: 15_000 }
const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-relay-p0-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('P0 connection and relay fixes', () => {
  it('dials a v4 dual-relay pairing code via its pinned own relay when signed out without leaking tokens', async () => {
    const relays = new FakeRelays()
    relays.relay(MAIN).mode = 'silent'
    relays.relay(OWN).useAccessKey(OWN_ACCESS_KEY)

    const hostDir = tempDir()
    const hostKey = await generateKeyPair()
    const relayKey = await importRelayKey(await newRelaySeed())
    const relayId = await relayHostId(relayKey.publicKey)
    const hostRelay: HostRelay = {
      id: relayId,
      urls: [MAIN],
      own: { url: OWN, pin: OWN_PIN },
    }
    const pairing = new PairingCodes({
      hostKey: hostKey.publicKey,
      addresses: () => [],
      relay: () => hostRelay,
      send: () => {},
    })
    const server = new RemoteServer({
      staticKey: hostKey,
      devices: await DeviceStore.load(hostDir, log),
      activity: await ActivityLog.load(hostDir, log),
      pairing,
      discovery: new DiscoveryRequests({ send: () => {} }),
      host: { name: 'Studio', platform: 'darwin', version: '0.0.0-test' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: async () => memoryPorts()[0],
      relay: () => hostRelay,
      changed: () => {},
      log,
    })
    const ownHost = new RelayHost({
      main: OWN,
      own: { id: 'own', url: OWN, pin: OWN_PIN },
      id: relayId,
      key: relayKey,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: (socket) =>
        void webSocketTransport(socket, true).then((transport) =>
          server.accept(transport, 'official-relay'),
        ),
      changed: () => {},
      log,
    })
    ownHost.start()
    ownHost.setToken(OWN_ACCESS_KEY)
    cleanups.push(async () => {
      ownHost.stop()
      await server.stop('stopping')
    })
    await expect.poll(() => relays.relay(OWN).hosts.has(relayId), POLL).toBe(true)

    // Open a pairing code and verify it encodes as v4 carrying both official and pinned own relay.
    let waitingLink = ''
    let confirmAttempt: string | null = null
    const pairingWithListener = new PairingCodes({
      hostKey: hostKey.publicKey,
      addresses: () => [],
      relay: () => hostRelay,
      send: (_codeId, state) => {
        if (state.state === 'waiting') waitingLink = state.link
        if (state.state === 'confirm') confirmAttempt = state.attempt ?? null
      },
    })
    ;(server.options as { pairing: PairingCodes }).pairing = pairingWithListener
    pairingWithListener.open(1)
    const fragment = waitingLink.slice(waitingLink.indexOf('#') + 1)
    const decoded = decodePairing(fragment)!
    expect(decoded.version).toBe(DUAL_RELAY_PAIRING_VERSION)
    expect(decoded.relay).toEqual(hostRelay)

    const states: HostPairingState[] = []
    const client = new HostClient({
      key: await generateKeyPair(),
      hosts: await HostStore.load(tempDir(), log),
      client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
      name: () => 'Laptop',
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: (_id, state) => states.push(state),
      log,
      connect: async () => {
        throw new Error('No LAN')
      },
      relay: {
        main: MAIN,
        // Signed out / Local mode: must still dial own relay with token: null and verified pin.
        token: () => null,
        openSocket: relays.openSocket,
        fetchJson: relays.fetchJson,
      },
      timeoutMs: 5_000,
      networkCheckMs: null,
    })
    cleanups.push(() => client.stop())

    client.pair(1, decoded, 'MacBook Air')
    await expect.poll(() => confirmAttempt, POLL).not.toBeNull()
    pairingWithListener.answer(1, { add: true, name: 'Laptop', attempt: confirmAttempt! })
    await expect.poll(() => states.at(-1)?.state, POLL).toBe('added')

    expect(relays.relay(OWN).deviceTokens.length).toBeGreaterThan(0)
    expect(relays.relay(OWN).deviceTokens.every((tok) => tok === null)).toBe(true)
    expect(relays.pins.get(`wss://203.0.113.99:8443/v1/hosts/${relayId}/connect`)).toBe(OWN_PIN)
    expect(relays.relay(MAIN).sockets).toHaveLength(0)
  })

  it('races fastest verified pinned official regions during QR/link pairing when main is silent', async () => {
    const relays = new FakeRelays()
    relays.accounts.set('host-relay-token', 'account')
    relays.accounts.set('client-relay-token', 'account')
    // Simulate Cloudflare main relay stalled/blocked while bare-IP pinned China node is fast.
    relays.relay(MAIN).mode = 'silent'

    const hostDir = tempDir()
    const hostKey = await generateKeyPair()
    const relayKey = await importRelayKey(await newRelaySeed())
    const relayId = await relayHostId(relayKey.publicKey)
    let confirmAttempt: string | null = null
    let waitingLink = ''
    const pairing = new PairingCodes({
      hostKey: hostKey.publicKey,
      addresses: () => [],
      relay: () => ({ id: relayId, urls: [MAIN] }),
      send: (_codeId, state) => {
        if (state.state === 'waiting') waitingLink = state.link
        if (state.state === 'confirm') confirmAttempt = state.attempt ?? null
      },
    })
    const server = new RemoteServer({
      staticKey: hostKey,
      devices: await DeviceStore.load(hostDir, log),
      activity: await ActivityLog.load(hostDir, log),
      pairing,
      discovery: new DiscoveryRequests({ send: () => {} }),
      host: { name: 'Studio', platform: 'darwin', version: '0.0.0-test' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: async () => memoryPorts()[0],
      relay: () => ({ id: relayId, urls: [MAIN] }),
      changed: () => {},
      log,
    })
    const relayHost = new RelayHost({
      main: MAIN,
      id: relayId,
      key: relayKey,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: (socket) =>
        void webSocketTransport(socket, true).then((transport) =>
          server.accept(transport, 'official-relay'),
        ),
      changed: () => {},
      log,
    })
    relayHost.setPlan([
      { id: 'main', url: MAIN },
      { id: 'sh-1', url: SH, name: 'Shanghai', pin: SH_PIN },
    ])
    relayHost.start()
    relayHost.setToken('host-relay-token')
    cleanups.push(async () => {
      relayHost.stop()
      await server.stop('stopping')
    })
    await expect.poll(() => relays.relay(SH).hosts.has(relayId), POLL).toBe(true)

    pairing.open(1)
    const payload: PairingPayload = decodePairing(waitingLink.slice(waitingLink.indexOf('#') + 1))!
    expect(payload.version).toBe(PAIRING_VERSION)
    // Pairing code carries only domain origin MAIN (never raw IP).
    expect(payload.relay).toEqual({ id: relayId, urls: [MAIN] })

    const clientRegions: ClientRegions = {
      hostRegions: async () => {},
      ranked: () => null,
      activeRegions: () => [
        { id: 'sh-1', url: SH, name: 'Shanghai', pin: SH_PIN, rtt: 18 },
        { id: 'hk-1', url: HK, name: 'Hong Kong', rtt: 55 },
        { id: 'main', url: MAIN, rtt: 260 },
      ],
      preferMessage: () => null,
      dialed: () => {},
      drained: () => {},
      allowed: (urls) => urls,
    }
    const states: HostPairingState[] = []
    const client = new HostClient({
      key: await generateKeyPair(),
      hosts: await HostStore.load(tempDir(), log),
      client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
      name: () => 'Laptop',
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: (_id, state) => states.push(state),
      log,
      connect: async () => {
        throw new Error('No LAN')
      },
      relay: {
        main: MAIN,
        token: () => 'client-relay-token',
        openSocket: relays.openSocket,
        fetchJson: relays.fetchJson,
        regions: clientRegions,
      },
      timeoutMs: 5_000,
      networkCheckMs: null,
    })
    cleanups.push(() => client.stop())

    client.pair(1, payload, 'MacBook Air')
    await expect.poll(() => confirmAttempt, POLL).not.toBeNull()
    pairing.answer(1, { add: true, name: 'Laptop', attempt: confirmAttempt! })
    await expect.poll(() => states.at(-1)?.state, POLL).toBe('added')

    // Joined directly via pinned SH node with verified pin without waiting on silent MAIN.
    expect(relays.pins.get(`wss://203.0.113.7:7443/v1/hosts/${relayId}/connect`)).toBe(SH_PIN)
    expect(states.at(-1)).toMatchObject({
      state: 'added',
      host: { connection: { state: 'online', relay: SH } },
    })
    const pairedState = states.at(-1)
    if (pairedState?.state === 'added' && pairedState.host.connection.state === 'online') {
      expect('relay' in pairedState.host.connection && pairedState.host.connection.own).toBeFalsy()
    }
  })

  it('discovers and pairs directly over bare-IP pinned regional nodes when main is down', async () => {
    const relays = new FakeRelays()
    relays.accounts.set('host-relay-token', 'account')
    relays.accounts.set('client-relay-token', 'account')
    relays.relay(MAIN).mode = 'down'
    relays.relay(SH).features = [HOSTS_FEATURE]

    const hostDir = tempDir()
    const hostKey = await generateKeyPair()
    const relayKey = await importRelayKey(await newRelaySeed())
    const relayId = await relayHostId(relayKey.publicKey)
    const discovery = new DiscoveryRequests({ send: () => {} })
    const server = new RemoteServer({
      staticKey: hostKey,
      devices: await DeviceStore.load(hostDir, log),
      activity: await ActivityLog.load(hostDir, log),
      pairing: new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [],
        send: () => {},
      }),
      discovery,
      host: { name: 'Shanghai Studio', platform: 'darwin', version: '0.0.0-test' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: async () => memoryPorts()[0],
      account: () => 'account',
      relay: () => ({ id: relayId, urls: [MAIN] }),
      relayId: () => relayId,
      changed: () => {},
      log,
    })
    const relayHost = new RelayHost({
      main: MAIN,
      id: relayId,
      key: relayKey,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: (socket) =>
        void webSocketTransport(socket, true).then((transport) =>
          server.accept(transport, 'official-relay'),
        ),
      profile: () =>
        discovery.on ? hostProfile(hostKey.publicKey, server.options.host.name, 'darwin') : null,
      changed: () => {},
      log,
    })
    relayHost.setPlan([
      { id: 'main', url: MAIN },
      { id: 'sh-1', url: SH, name: 'Shanghai', pin: SH_PIN },
    ])
    relayHost.start()
    relayHost.setToken('host-relay-token')
    discovery.setEnabled(true)
    relayHost.profileChanged()
    cleanups.push(async () => {
      relayHost.stop()
      await server.stop('stopping')
    })
    await expect.poll(() => relays.relay(SH).hosts.get(relayId)?.profile, POLL).toBeTruthy()

    const clientRegions: ClientRegions = {
      hostRegions: async () => {},
      ranked: () => null,
      activeRegions: () => [{ id: 'sh-1', url: SH, name: 'Shanghai', pin: SH_PIN, rtt: 15 }],
      preferMessage: () => null,
      dialed: () => {},
      drained: () => {},
      allowed: (urls) => urls,
    }
    const states: HostPairingState[] = []
    const client = new HostClient({
      key: await generateKeyPair(),
      hosts: await HostStore.load(tempDir(), log),
      client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
      name: () => 'Laptop',
      account: () => 'account',
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: (_id, state) => states.push(state),
      log,
      relay: {
        main: MAIN,
        token: () => 'client-relay-token',
        openSocket: relays.openSocket,
        fetchJson: relays.fetchJson,
        regions: clientRegions,
      },
      timeoutMs: 5_000,
      networkCheckMs: null,
    })
    cleanups.push(() => client.stop())

    const discovered = await client.discover(null)
    expect(discovered).toEqual({
      state: 'ok',
      hosts: [
        {
          relayId,
          publicKey: Buffer.from(hostKey.publicKey).toString('base64'),
          name: 'Shanghai Studio',
          platform: 'darwin',
        },
      ],
    })
    // fetchJson received the verified certificate pin for the bare-IP China region.
    expect(relays.pins.get(`${SH}/v1/hosts`)).toBe(SH_PIN)

    // Pairing with the discovered host dials SH directly with its verified pin (not down MAIN).
    client.pairDiscovered(1, relayId, null, 'MacBook Air')
    await expect.poll(() => states.at(-1)?.state, POLL).toBe('compare')
    // Owner approves first, before initiator clicks match (both orders supported). The device
    // compares as soon as it sent its hello, so the owner may not be asked yet.
    await expect.poll(() => discovery.answer(1, true, 'Laptop'), POLL).toBe(true)
    client.matchPairing(1, true)
    await expect.poll(() => states.at(-1)?.state, POLL).toBe('added')
    expect(relays.pins.get(`wss://203.0.113.7:7443/v1/hosts/${relayId}/connect`)).toBe(SH_PIN)
    expect(states.at(-1)).toMatchObject({
      state: 'added',
      host: { connection: { state: 'online', relay: SH } },
    })
    const discoveredState = states.at(-1)
    if (discoveredState?.state === 'added' && discoveredState.host.connection.state === 'online') {
      expect(
        'relay' in discoveredState.host.connection && discoveredState.host.connection.own,
      ).toBeFalsy()
    }
  })

  it('auto-heals an offline already-paired host when account discovery finds it on a new relay', async () => {
    const relays = new FakeRelays()
    relays.accounts.set('host-relay-token', 'account')
    relays.accounts.set('client-relay-token', 'account')
    relays.relay(MAIN).mode = 'down'
    relays.relay(SH).features = [HOSTS_FEATURE]

    const hostDir = tempDir()
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const relayKey = await importRelayKey(await newRelaySeed())
    const relayId = await relayHostId(relayKey.publicKey)
    const devices = await DeviceStore.load(hostDir, log)
    await devices.add({
      publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
      name: 'Laptop',
      kind: 'desktop',
      platform: 'darwin',
      model: '',
    })
    const discovery = new DiscoveryRequests({ send: () => {} })
    const server = new RemoteServer({
      staticKey: hostKey,
      devices,
      activity: await ActivityLog.load(hostDir, log),
      pairing: new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [],
        send: () => {},
      }),
      discovery,
      host: { name: 'Studio', platform: 'darwin', version: '0.0.0-test' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: async () => memoryPorts()[0],
      account: () => 'account',
      relay: () => ({ id: relayId, urls: [MAIN] }),
      relayId: () => relayId,
      changed: () => {},
      log,
    })
    const relayHost = new RelayHost({
      main: MAIN,
      id: relayId,
      key: relayKey,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: (socket) =>
        void webSocketTransport(socket, true).then((transport) =>
          server.accept(transport, 'official-relay'),
        ),
      profile: () =>
        discovery.on ? hostProfile(hostKey.publicKey, server.options.host.name, 'darwin') : null,
      changed: () => {},
      log,
    })
    relayHost.setPlan([
      { id: 'main', url: MAIN },
      { id: 'sh-1', url: SH, name: 'Shanghai', pin: SH_PIN },
    ])
    relayHost.start()
    relayHost.setToken('host-relay-token')
    discovery.setEnabled(true)
    relayHost.profileChanged()
    cleanups.push(async () => {
      relayHost.stop()
      await server.stop('stopping')
    })
    await expect.poll(() => relays.relay(SH).hosts.get(relayId)?.profile, POLL).toBeTruthy()

    // Client already paired with Studio earlier while Studio had no relay (direct-only), so it is
    // stuck offline now that LAN is unreachable.
    const hosts = await HostStore.load(tempDir(), log)
    const known = (await hosts.add({
      publicKey: Buffer.from(hostKey.publicKey).toString('base64'),
      name: 'Studio',
      platform: 'darwin',
      version: '0.0.0-test',
      addresses: [],
      deviceName: 'Laptop',
      account: 'account',
    }))!
    const clientRegions: ClientRegions = {
      hostRegions: async () => {},
      ranked: () => null,
      activeRegions: () => [{ id: 'sh-1', url: SH, name: 'Shanghai', pin: SH_PIN, rtt: 15 }],
      preferMessage: () => null,
      dialed: () => {},
      drained: () => {},
      allowed: (urls) => urls,
    }
    const client = new HostClient({
      key: deviceKey,
      hosts,
      client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
      name: () => 'Laptop',
      account: () => 'account',
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: () => {},
      log,
      connect: async () => {
        throw new Error('No LAN')
      },
      relay: {
        main: MAIN,
        token: () => 'client-relay-token',
        openSocket: relays.openSocket,
        fetchJson: relays.fetchJson,
        regions: clientRegions,
      },
      retryDelay: () => 60_000,
      timeoutMs: 5_000,
      networkCheckMs: null,
    })
    cleanups.push(() => client.stop())
    client.start()
    await expect
      .poll(() => client.list().find((h) => h.id === known.id)?.connection.state, POLL)
      .toBe('offline')

    // Account discovery spots Studio on SH, excludes it from unpaired hosts, updates its stored
    // relay metadata, and wakes the offline link so it comes online automatically over SH.
    expect(await client.discover(null)).toEqual({ state: 'ok', hosts: [] })
    await expect
      .poll(() => client.list().find((h) => h.id === known.id)?.connection, POLL)
      .toMatchObject({ state: 'online', relay: SH })
    const healedConn = client.list().find((h) => h.id === known.id)?.connection
    expect(healedConn?.state === 'online' && 'relay' in healedConn && healedConn.own).toBeFalsy()
    expect(hosts.get(known.id)?.relay).toEqual({ id: relayId, urls: [MAIN] })
  })

  it('keeps binary pairing codes at v4 for community + single own in priority mode while welcome carries policy, and preserves official-only bare-IP HostRelay', async () => {
    const relayKey = await importRelayKey(await newRelaySeed())
    const relayId = await relayHostId(relayKey.publicKey)
    const hostKey = await generateKeyPair()
    const secret = crypto.getRandomValues(new Uint8Array(32))
    const ownEndpoint = { id: 'default', url: OWN, pin: OWN_PIN }
    const priorityPolicy = {
      mode: 'priority' as const,
      order: ['community', `own:${OWN}`],
    }

    // Community + single own in priority mode:
    // - binary pairing payload omits owns/groups/policy so encodePairing stays v4 for older clients
    // - JSON welcome / relay.moved payload keeps full owns/groups/policy
    const pairingPayloadRelay = buildHostRelayPayload({
      relayId,
      cloudUrls: [MAIN],
      ownEndpoints: [ownEndpoint],
      groups: ['community'],
      officialEnabled: false,
      communityEnabled: true,
      ownRelayCount: 1,
      relayMode: 'priority',
      policy: priorityPolicy,
      forPairing: true,
    })
    expect(pairingPayloadRelay).toEqual({
      id: relayId,
      urls: [MAIN],
      own: ownEndpoint,
    })
    const encodedV4 = encodePairing({
      version: PAIRING_VERSION,
      hostKey: hostKey.publicKey,
      secret,
      addresses: [],
      relay: pairingPayloadRelay!,
    })
    const decodedV4 = decodePairing(encodedV4)!
    expect(decodedV4.version).toBe(DUAL_RELAY_PAIRING_VERSION)
    expect(decodedV4.relay).toEqual({
      id: relayId,
      urls: [MAIN],
      own: { url: OWN, pin: OWN_PIN },
    })

    const welcomePayloadRelay = buildHostRelayPayload({
      relayId,
      cloudUrls: [MAIN],
      ownEndpoints: [ownEndpoint],
      groups: ['community'],
      officialEnabled: false,
      communityEnabled: true,
      ownRelayCount: 1,
      relayMode: 'priority',
      policy: priorityPolicy,
      forPairing: false,
    })
    expect(welcomePayloadRelay).toEqual({
      id: relayId,
      urls: [MAIN],
      own: ownEndpoint,
      owns: [ownEndpoint],
      groups: ['community'],
      policy: priorityPolicy,
    })

    // Official-only bare-IP host (cloudUrls === [], no own relays): must return non-null HostRelay
    // and encode as v5 so clients know official group is active and dial verified active official nodes.
    const officialOnlyPolicy = { mode: 'priority' as const, order: ['official'] }
    const officialBareIp = buildHostRelayPayload({
      relayId,
      cloudUrls: [],
      ownEndpoints: [],
      groups: ['official'],
      officialEnabled: true,
      communityEnabled: false,
      ownRelayCount: 0,
      relayMode: 'priority',
      policy: officialOnlyPolicy,
      forPairing: true,
    })
    expect(officialBareIp).toEqual({
      id: relayId,
      urls: [],
      groups: ['official'],
      policy: officialOnlyPolicy,
    })
    expect(isOwnRelay(officialBareIp!, MAIN)).toBe(false)
    const encodedV5 = encodePairing({
      version: PAIRING_VERSION,
      hostKey: hostKey.publicKey,
      secret,
      addresses: [],
      relay: officialBareIp!,
    })
    const decodedV5 = decodePairing(encodedV5)!
    expect(decodedV5.version).toBe(MULTI_RELAY_PAIRING_VERSION)
    expect(decodedV5.relay).toEqual({
      id: relayId,
      urls: [],
      groups: ['official'],
      policy: officialOnlyPolicy,
    })

    // Hybrid bare-IP official + single own stays non-own-only via groups: ['official'].
    const hybridBareIpOwn = buildHostRelayPayload({
      relayId,
      cloudUrls: [],
      ownEndpoints: [ownEndpoint],
      groups: ['official'],
      officialEnabled: true,
      communityEnabled: false,
      ownRelayCount: 1,
      relayMode: 'priority',
      policy: { mode: 'priority', order: ['official', `own:${OWN}`] },
      forPairing: false,
    })
    expect(hybridBareIpOwn).not.toBeNull()
    expect(isOwnRelay(hybridBareIpOwn!, MAIN)).toBe(false)
  })
})
