// Pairing with a host of the same Kettu account end to end: the host on the test relay with its
// profile, this computer's client listing it and pairing with it through the relay.

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Channel } from '@shared/remote/channel'
import {
  DISCOVER_PROLOGUE,
  accountComputers,
  attachClientKinds,
  discoveryNonce,
  parsePairCommit,
  parsePairReveal,
  parseReverseHost,
  revealMatches,
  type DiscoveryRequestEvent,
  type ReverseGrant,
  type ReverseHost,
} from '@shared/remote/discovery'
import { FakeRelays } from '@shared/remote/fake-relay'
import type { HostPairingState } from '@shared/remote/hosts'
import { Handshake, generateKeyPair } from '@shared/remote/noise'
import {
  BROWSER_FEATURE,
  PROTOCOL_VERSION,
  parseHello,
  type Welcome,
} from '@shared/remote/protocol'
import {
  decodeRelayBytes,
  encodeRelayBytes,
  hostProfile,
  importRelayKey,
  newRelaySeed,
  relayHostId,
} from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import type { Transport } from '@shared/remote/transport'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts } from './testing/memory'

const MAIN = 'https://relay.test'
// A busy machine takes seconds over a handshake; a poll ends as soon as it holds.
const POLL = { timeout: 15_000 }

const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-account-pairing-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

/**
 * `reverse`: the host is a desktop app, whose own client takes the laptop's host. `laptopRelay`:
 * the relay the laptop's own host serves through, the Kettu relay unless given.
 */
async function setup(
  laptopToken = 'laptop-token',
  options: {
    reverse?: boolean
    laptopRelay?: { urls: string[]; pin?: string }
    hostName?: string
    systemName?: string
    hostDeviceId?: string
    hostClientId?: string | null
    relayClientId?: string
  } = {},
) {
  const relays = new FakeRelays()
  relays.accounts.set('host-token', 'account')
  relays.accounts.set('laptop-token', 'account')
  relays.accounts.set('stranger-token', 'another account')
  if (options.relayClientId) relays.clientIds.set('host-token', options.relayClientId)

  const hostDir = tempDir()
  const hostKey = await generateKeyPair()
  const relayKey = await importRelayKey(await newRelaySeed())
  const relayId = await relayHostId(relayKey.publicKey)
  const events: DiscoveryRequestEvent[] = []
  const discovery = new DiscoveryRequests({ send: (event) => events.push(event) })
  const studioKey = await generateKeyPair()
  const studioHosts = await HostStore.load(tempDir(), log)
  const studioClient = new HostClient({
    key: studioKey,
    hosts: studioHosts,
    client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26' },
    name: () => 'Studio',
    changed: () => {},
    pairing: () => {},
    log,
    account: () => 'account',
    relay: {
      main: MAIN,
      token: () => 'host-token',
      openSocket: relays.openSocket,
      fetchJson: relays.fetchJson,
    },
    timeoutMs: 15_000,
  })
  cleanups.push(() => studioClient.stop())
  const server: RemoteServer = new RemoteServer({
    staticKey: hostKey,
    devices: await DeviceStore.load(hostDir, log),
    activity: await ActivityLog.load(hostDir, log),
    pairing: new PairingCodes({ hostKey: hostKey.publicKey, addresses: () => [], send: () => {} }),
    discovery,
    host: {
      name: options.hostName ?? 'Studio',
      platform: 'darwin',
      version: '0.0.0-test',
      ...(options.systemName ? { systemName: options.systemName } : {}),
      ...(options.hostDeviceId ? { deviceId: options.hostDeviceId } : {}),
    },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    account: () => 'account',
    ...(options.hostClientId !== undefined ? { clientId: () => options.hostClientId ?? null } : {}),
    relay: () => ({ id: relayId, urls: [MAIN] }),
    relayId: () => relayId,
    reverseHosts: () => options.reverse === true,
    admin: async (_, method, params) => {
      const host = method === 'remote.addReverseHost' ? parseReverseHost(params) : null
      if (!host) return { error: { code: 'invalid_params', message: 'Not this call' } }
      const grant = await studioClient.addReverseHost(host)
      return grant ? { result: grant } : { error: { code: 'unavailable', message: 'Not kept' } }
    },
    changed: () => {},
    log,
  })
  const relay = new RelayHost({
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
  relay.start()
  relay.setToken('host-token')
  discovery.setEnabled(true)
  relay.profileChanged()
  cleanups.push(async () => {
    relay.stop()
    await server.stop('stopping')
  })

  const states: HostPairingState[] = []
  // The laptop's own host, which the reverse grant hands the host.
  const laptopHost: ReverseHost = {
    relayId: await relayHostId((await importRelayKey(await newRelaySeed())).publicKey),
    publicKey: base64((await generateKeyPair()).publicKey),
    name: 'Laptop',
    platform: 'darwin',
    relays: options.laptopRelay?.urls ?? [MAIN],
    ...(options.laptopRelay?.pin ? { pin: options.laptopRelay.pin } : {}),
    version: '1.0.0',
  }
  const grants: ReverseGrant[] = []
  const client = new HostClient({
    key: await generateKeyPair(),
    hosts: await HostStore.load(tempDir(), log),
    client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
    name: () => 'Laptop',
    changed: () => {},
    pairing: (_, state) => states.push(state),
    log,
    reverse: {
      own: () => laptopHost,
      grant: async (grant) => {
        grants.push(grant)
        return true
      },
    },
    relay: {
      main: MAIN,
      token: () => laptopToken,
      openSocket: relays.openSocket,
      fetchJson: relays.fetchJson,
    },
    timeoutMs: 15_000,
  })
  cleanups.push(() => client.stop())
  await expect.poll(() => relays.relay(MAIN).hosts.get(relayId)?.profile, POLL).toBeTruthy()
  return {
    relays,
    relay,
    relayId,
    hostKey,
    server,
    discovery,
    events,
    client,
    states,
    studioKey,
    studioHosts,
    laptopHost,
    grants,
  }
}

describe('pairing with a host of the account through the relay', { timeout: 60_000 }, () => {
  it('lists the host, shows the same code on both sides, and adds it once both say yes', async () => {
    const t = await setup()
    const publicKey = Buffer.from(t.hostKey.publicKey).toString('base64')
    expect(await t.client.discover(null)).toEqual({
      state: 'ok',
      hosts: [{ relayId: t.relayId, publicKey, name: 'Studio', platform: 'darwin' }],
    })
    // This computer's own host is not one to pair with.
    expect(await t.client.discover(publicKey)).toEqual({ state: 'ok', hosts: [] })

    t.client.pairDiscovered(1, t.relayId, null, 'MacBook Air')
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => t.events.length, POLL).toBe(1)
    const asked = t.events[0]!.request
    const compared = t.states.at(-1)!
    if (asked.state !== 'confirm' || compared.state !== 'compare') throw new Error('Not asked')
    // Both sides worked the code out of the same exchange.
    expect(compared).toEqual({
      state: 'compare',
      code: asked.code,
      matched: false,
      transcript: asked.transcript,
    })
    expect(asked.device).toMatchObject({ name: 'Laptop', model: 'MacBook Air', kind: 'desktop' })

    t.client.matchPairing(1, true)
    expect(t.states.at(-1)).toMatchObject({ state: 'compare', code: asked.code, matched: true })
    t.discovery.answer(1, true, 'Laptop')
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('added')
    const added = t.states.at(-1)!
    expect(added).toMatchObject({
      state: 'added',
      host: { publicKey, name: 'Studio', relay: { id: t.relayId, urls: [MAIN] } },
    })
    // Paired now, it is no longer listed.
    expect(await t.client.discover(null)).toEqual({ state: 'ok', hosts: [] })
  })

  it('updates the device name when re-approved before confirmation and propagates re-adds to the client', async () => {
    const t = await setup()
    t.client.pairDiscovered(1, t.relayId, null, 'MacBook Air')
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => t.events.length, POLL).toBe(1)

    // Owner mistypes the name before the device confirms, then corrects it via `requests add`.
    expect(t.discovery.answer(1, true, 'Wrong Laptop')).toBe(true)
    expect(t.discovery.answer(1, true, 'Work Laptop')).toBe(true)
    t.client.matchPairing(1, true)
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('added')
    const added = t.states.at(-1)!
    if (added.state !== 'added') throw new Error('Not added')
    expect(added.host.deviceName).toBe('Work Laptop')

    // Re-adding the same paired device under another name notifies the live client session.
    const paired = t.server.options.devices.list()[0]!
    expect(paired.name).toBe('Work Laptop')
    await t.server.addDevice(
      {
        publicKey: paired.publicKey,
        name: 'Studio Laptop',
        kind: paired.kind,
        platform: paired.platform,
        model: paired.model,
        account: paired.account,
      },
      'account',
    )
    await expect
      .poll(() => t.client.statusOf(added.host.id)?.deviceName, POLL)
      .toBe('Studio Laptop')
  })

  it('ends when this computer says the codes differ, and the host hears it', async () => {
    const t = await setup()
    t.client.pairDiscovered(1, t.relayId, null, 'MacBook Air')
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => t.events.length, POLL).toBe(1)
    t.client.matchPairing(1, false)
    expect(t.states.at(-1)).toEqual({ state: 'failed', reason: 'void' })
    await expect
      .poll(() => t.events.at(-1)?.request, POLL)
      .toEqual({
        state: 'closed',
        reason: 'cancelled',
      })
  })

  it("lists nothing of another account's hosts, and a host off the list is offline", async () => {
    const t = await setup('stranger-token')
    expect(await t.client.discover(null)).toEqual({ state: 'ok', hosts: [] })
    t.client.pairDiscovered(1, t.relayId, null, 'MacBook Air')
    await expect
      .poll(() => t.states.at(-1), POLL)
      .toEqual({ state: 'failed', reason: 'host_offline' })
  })

  it('takes the host off the list once it no longer lets devices find it', async () => {
    const t = await setup()
    t.discovery.setEnabled(false)
    t.relay.profileChanged()
    await expect.poll(() => t.relays.relay(MAIN).hosts.get(t.relayId)?.profile, POLL).toBeNull()
    expect(await t.client.discover(null)).toEqual({ state: 'ok', hosts: [] })
  })

  it('lets a desktop host use this computer too once added, with no second code', async () => {
    const t = await setup('laptop-token', { reverse: true })
    t.client.pairDiscovered(1, t.relayId, null, 'MacBook Air')
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => t.events.length, POLL).toBe(1)
    t.client.matchPairing(1, true, true)
    expect(t.discovery.answer(1, true, 'Laptop')).toBe(true)
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('added')
    expect(t.states.at(-1)).toMatchObject({ state: 'added', reverse: 'added' })
    expect(t.grants).toEqual([
      { deviceKey: base64(t.studioKey.publicKey), name: 'Studio', platform: 'macOS 26' },
    ])
    expect(t.studioHosts.list()).toEqual([
      expect.objectContaining({
        publicKey: t.laptopHost.publicKey,
        name: 'Laptop',
        relay: { id: t.laptopHost.relayId, urls: [MAIN] },
        account: 'account',
      }),
    ])
  })

  it('says a host that cannot use this computer back does not, and grants nothing', async () => {
    const t = await setup()
    t.client.pairDiscovered(1, t.relayId, null, 'MacBook Air')
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => t.events.length, POLL).toBe(1)
    t.client.matchPairing(1, true, true)
    expect(t.discovery.answer(1, true, 'Laptop')).toBe(true)
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('added')
    expect(t.states.at(-1)).toMatchObject({ state: 'added', reverse: 'unsupported' })
    expect(t.grants).toEqual([])
    expect(t.studioHosts.list()).toEqual([])
  })

  it("keeps the pin of this computer's own relay at an IP address for the host it lets in", async () => {
    const pin = encodeRelayBytes(new Uint8Array(32).fill(7))
    const own = 'https://203.0.113.7:8443'
    const t = await setup('laptop-token', { reverse: true, laptopRelay: { urls: [own], pin } })
    t.client.pairDiscovered(1, t.relayId, null, 'MacBook Air')
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => t.events.length, POLL).toBe(1)
    t.client.matchPairing(1, true, true)
    expect(t.discovery.answer(1, true, 'Laptop')).toBe(true)
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('added')
    expect(t.states.at(-1)).toMatchObject({ state: 'added', reverse: 'added' })
    expect(t.studioHosts.list()).toEqual([
      expect.objectContaining({
        publicKey: t.laptopHost.publicKey,
        relay: { id: t.laptopHost.relayId, urls: [own], pin },
      }),
    ])
  })

  it('converges without a ghost computer after a paired host is renamed', async () => {
    const family = '550e8400-e29b-41d4-a716-446655440000'
    const t = await setup('laptop-token', {
      hostName: 'Miyuu-mini.local',
      systemName: 'Miyuu-mini.local',
      hostClientId: family,
    })
    t.client.pairDiscovered(1, t.relayId, null, 'MacBook Air')
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => t.events.length, POLL).toBe(1)
    t.client.matchPairing(1, true)
    expect(t.discovery.answer(1, true, 'Laptop')).toBe(true)
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('added')

    // Host renames itself and refreshes its relay profile while connected.
    t.server.setHostName('mini')
    t.relay.profileChanged()
    await expect
      .poll(() => t.relays.relay(MAIN).hosts.get(t.relayId)?.profile?.name, POLL)
      .toBe('mini')
    await expect.poll(() => t.client.list()[0]?.name, POLL).toBe('mini')

    const known = t.client.list().filter((host) => !host.removed)
    expect(known[0]).toMatchObject({
      name: 'mini',
      systemName: 'Miyuu-mini.local',
      clientId: family,
      aliases: ['Miyuu-mini.local'],
    })

    const discovered = await t.client.discover(null)
    expect(discovered).toEqual({ state: 'ok', hosts: [] })
    const now = Date.now()
    const computers = accountComputers({
      listed: discovered.state === 'ok' ? discovered.hosts : [],
      known,
      clients: [
        {
          id: family,
          kind: 'desktop',
          name: 'Miyuu-mini.local',
          os: 'macOS 26.1',
          lastUsedAt: now - 30_000,
          current: false,
        },
      ],
      account: 'account',
      now,
    })
    expect(computers).toEqual([{ name: 'mini', platform: 'darwin', state: 'added' }])
  })

  it('clears a stale local displayName when a host broadcasts host.renamed and preserves systemName', async () => {
    const t = await setup('laptop-token', {
      hostName: 'AmigoerdeMac-Mini.local',
      systemName: 'AmigoerdeMac-Mini.local',
      hostDeviceId: 'ab'.repeat(16),
    })
    t.client.pairDiscovered(1, t.relayId, null, 'MacBook Air')
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => t.events.length, POLL).toBe(1)
    t.client.matchPairing(1, true)
    expect(t.discovery.answer(1, true, 'Laptop')).toBe(true)
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('added')

    const hostId = t.client.list()[0].id
    expect(t.client.list()[0].systemName).toBe('AmigoerdeMac-Mini.local')
    expect(t.client.list()[0].deviceId).toBe('ab'.repeat(16))

    // Simulate a legacy desktop-only local alias, then receive a canonical host.renamed broadcast.
    expect(t.client.setDisplayName(hostId, 'Old Local Alias')).toBe(true)
    expect(t.client.list()[0].displayName).toBe('Old Local Alias')

    t.server.setHostName('amigoer')
    await expect.poll(() => t.client.list()[0]?.name, POLL).toBe('amigoer')
    expect(t.client.list()[0]).toMatchObject({
      name: 'amigoer',
      systemName: 'AmigoerdeMac-Mini.local',
    })
    expect(t.client.list()[0].displayName).toBeUndefined()
    expect(t.client.list()[0].aliases).toEqual(
      expect.arrayContaining(['AmigoerdeMac-Mini.local', 'Old Local Alias']),
    )
  })

  it('converges without a ghost computer when a host was renamed before pairing', async () => {
    const family = '660e8400-e29b-41d4-a716-446655440000'
    const t = await setup('laptop-token', {
      hostName: 'mini',
      systemName: 'Miyuu-mini.local',
      hostClientId: family,
    })
    t.client.pairDiscovered(1, t.relayId, null, 'MacBook Air')
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => t.events.length, POLL).toBe(1)
    t.client.matchPairing(1, true)
    expect(t.discovery.answer(1, true, 'Laptop')).toBe(true)
    await expect.poll(() => t.states.at(-1)?.state, POLL).toBe('added')

    const known = t.client.list().filter((host) => !host.removed)
    expect(known[0]).toMatchObject({
      name: 'mini',
      systemName: 'Miyuu-mini.local',
      clientId: family,
      aliases: ['Miyuu-mini.local'],
    })
    const now = Date.now()
    const computers = accountComputers({
      listed: [],
      known,
      clients: [
        {
          id: family,
          kind: 'desktop',
          name: 'Miyuu-mini.local',
          os: 'macOS 26.1',
          lastUsedAt: now - 10_000,
          current: false,
        },
      ],
      account: 'account',
      now,
    })
    expect(computers).toEqual([{ name: 'mini', platform: 'darwin', state: 'added' }])
  })

  it('deduplicates an unpaired renamed host end-to-end when relay lists its clientId', async () => {
    const family = '770e8400-e29b-41d4-a716-446655440000'
    const t = await setup('laptop-token', {
      hostName: 'company-windows',
      systemName: 'DESKTOP-0N667TT',
      hostClientId: family,
      relayClientId: family,
    })

    const discovered = await t.client.discover(null)
    expect(discovered).toEqual({
      state: 'ok',
      hosts: [
        {
          relayId: t.relayId,
          publicKey: base64(t.hostKey.publicKey),
          name: 'company-windows',
          platform: 'darwin',
          clientId: family,
        },
      ],
    })
    if (discovered.state !== 'ok') throw new Error('Expected ok discovery result')

    const now = Date.now()
    const clients = [
      {
        id: family,
        kind: 'desktop',
        name: 'DESKTOP-0N667TT',
        os: 'Windows 11',
        lastUsedAt: now - 15_000,
        current: false,
      },
    ]
    expect(
      accountComputers({
        listed: discovered.hosts,
        known: [],
        clients,
        account: 'account',
        now,
      }),
    ).toEqual([])
    expect(attachClientKinds(discovered.hosts, clients)).toEqual([
      { ...discovered.hosts[0], kind: 'desktop' },
    ])
  })

  it('无头 daemon 出向连接不上报 BROWSER_FEATURE，且支持与桌面端双向反向配对', async () => {
    const relays = new FakeRelays()
    relays.accounts.set('daemon-token', 'account')
    relays.accounts.set('desktop-token', 'account')

    // 1. 构建无头 daemon 主机（含入向 server + 出向 browser: false 的 HostClient）
    const daemonDir = tempDir()
    const daemonHostKey = await generateKeyPair()
    const daemonRelayKey = await importRelayKey(await newRelaySeed())
    const daemonRelayId = await relayHostId(daemonRelayKey.publicKey)
    const daemonEvents: DiscoveryRequestEvent[] = []
    const daemonDiscovery = new DiscoveryRequests({ send: (event) => daemonEvents.push(event) })
    const daemonDeviceKey = await generateKeyPair()
    const daemonHosts = await HostStore.load(tempDir(), log)
    const daemonClient = new HostClient({
      key: daemonDeviceKey,
      hosts: daemonHosts,
      client: { kind: 'daemon', version: '1.0.0', platform: 'Linux' },
      browser: false,
      name: () => 'BuildBox',
      changed: () => {},
      pairing: () => {},
      log,
      account: () => 'account',
      relay: {
        main: MAIN,
        token: () => 'daemon-token',
        openSocket: relays.openSocket,
        fetchJson: relays.fetchJson,
      },
      timeoutMs: 15_000,
    })
    cleanups.push(() => daemonClient.stop())

    // 校验无头 daemon 客户端的 hello 能力位不包含 BROWSER_FEATURE，而默认桌面端仍包含
    expect(daemonClient.hello().features).not.toContain(BROWSER_FEATURE)
    expect(daemonClient.hello().client.kind).toBe('daemon')

    const daemonServer = new RemoteServer({
      staticKey: daemonHostKey,
      devices: await DeviceStore.load(daemonDir, log),
      activity: await ActivityLog.load(daemonDir, log),
      pairing: new PairingCodes({
        hostKey: daemonHostKey.publicKey,
        addresses: () => [],
        send: () => {},
      }),
      discovery: daemonDiscovery,
      host: { name: 'BuildBox', platform: 'linux', version: '1.0.0' },
      uploads: path.join(daemonDir, 'uploads'),
      openAgentPort: async () => memoryPorts()[0],
      account: () => 'account',
      relay: () => ({ id: daemonRelayId, urls: [MAIN] }),
      relayId: () => daemonRelayId,
      reverseHosts: () => true,
      admin: async (_, method, params) => {
        const host = method === 'remote.addReverseHost' ? parseReverseHost(params) : null
        if (!host) return { error: { code: 'invalid_params', message: 'Not this call' } }
        const grant = await daemonClient.addReverseHost(host)
        return grant ? { result: grant } : { error: { code: 'unavailable', message: 'Not kept' } }
      },
      changed: () => {},
      log,
    })
    const daemonRelay = new RelayHost({
      main: MAIN,
      id: daemonRelayId,
      key: daemonRelayKey,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: (socket) =>
        void webSocketTransport(socket, true).then((transport) =>
          daemonServer.accept(transport, 'official-relay'),
        ),
      profile: () =>
        daemonDiscovery.on
          ? hostProfile(daemonHostKey.publicKey, daemonServer.options.host.name, 'linux')
          : null,
      changed: () => {},
      log,
    })
    daemonRelay.start()
    daemonRelay.setToken('daemon-token')
    daemonDiscovery.setEnabled(true)
    daemonRelay.profileChanged()
    cleanups.push(async () => {
      daemonRelay.stop()
      await daemonServer.stop('stopping')
    })
    await expect.poll(() => relays.relay(MAIN).hosts.get(daemonRelayId)?.profile, POLL).toBeTruthy()

    // 2. 桌面端连接该 daemon 并勾选 reverse: true 发起双向配对
    const desktopStates: HostPairingState[] = []
    const desktopGrants: ReverseGrant[] = []
    const desktopReverseHost: ReverseHost = {
      relayId: await relayHostId((await importRelayKey(await newRelaySeed())).publicKey),
      publicKey: base64((await generateKeyPair()).publicKey),
      name: 'MacBook',
      platform: 'darwin',
      relays: [MAIN],
      version: '1.0.0',
    }
    const desktopClient = new HostClient({
      key: await generateKeyPair(),
      hosts: await HostStore.load(tempDir(), log),
      client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
      name: () => 'MacBook',
      changed: () => {},
      pairing: (_, state) => desktopStates.push(state),
      log,
      reverse: {
        own: () => desktopReverseHost,
        grant: async (grant) => {
          desktopGrants.push(grant)
          return true
        },
      },
      relay: {
        main: MAIN,
        token: () => 'desktop-token',
        openSocket: relays.openSocket,
        fetchJson: relays.fetchJson,
      },
      timeoutMs: 15_000,
    })
    cleanups.push(() => desktopClient.stop())
    expect(desktopClient.hello().features).toContain(BROWSER_FEATURE)

    desktopClient.pairDiscovered(1, daemonRelayId, null, 'MacBook Pro')
    await expect.poll(() => desktopStates.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => daemonEvents.length, POLL).toBe(1)

    // 桌面端确认一致并请求双向互加，daemon 侧同意添加
    desktopClient.matchPairing(1, true, true)
    daemonDiscovery.answer(1, true, 'MacBook')
    await expect.poll(() => desktopStates.at(-1)?.state, POLL).toBe('added')

    // 双方互加成功：桌面端收到 daemon 的设备公钥，daemon 的 HostStore 保存了桌面端主机
    expect(desktopStates.at(-1)).toMatchObject({ state: 'added', reverse: 'added' })
    expect(desktopGrants).toEqual([
      {
        deviceKey: base64(daemonDeviceKey.publicKey),
        name: 'BuildBox',
        platform: 'Linux',
      },
    ])
    expect(daemonHosts.list()).toHaveLength(1)
    expect(daemonHosts.list()[0]).toMatchObject({
      name: 'MacBook',
      publicKey: desktopReverseHost.publicKey,
    })
  })

  it('supports account-free discovery and 6-digit pairing over a self-hosted own relay', async () => {
    const OWN = 'https://own.example.com'
    const ACCESS_KEY = 'krk_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'
    const relays = new FakeRelays()
    relays.relay(OWN).useAccessKey(ACCESS_KEY, true)

    const hostDir = tempDir()
    const hostKey = await generateKeyPair()
    const relayKey = await importRelayKey(await newRelaySeed())
    const relayId = await relayHostId(relayKey.publicKey)
    const events: DiscoveryRequestEvent[] = []
    const discovery = new DiscoveryRequests({ send: (event) => events.push(event) })
    discovery.setEnabled(true)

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
      host: { name: 'HomeNAS', platform: 'linux', version: '0.1.56' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: async () => memoryPorts()[0],
      account: () => null,
      relay: () => ({ id: relayId, urls: [], own: { url: OWN } }),
      relayId: () => relayId,
      changed: () => {},
      log,
    })
    cleanups.push(() => server.stop('stopping'))

    const ownHost = new RelayHost({
      main: OWN,
      own: { id: 'own', url: OWN },
      id: relayId,
      key: relayKey,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: (socket) =>
        void webSocketTransport(socket, true).then(
          (transport) => server.accept(transport, 'official-relay'),
          () => {},
        ),
      profile: () => (discovery.on ? hostProfile(hostKey.publicKey, 'HomeNAS', 'linux') : null),
      changed: () => {},
      log,
    })
    ownHost.start()
    ownHost.setToken(ACCESS_KEY)
    cleanups.push(() => ownHost.stop())
    await expect
      .poll(() => relays.relay(OWN).hosts.get(relayId)?.profile?.name, POLL)
      .toBe('HomeNAS')

    // 未登录任何官方 Kettu 账号（token = null, account = null），仅凭自建中继配置即可发现并完成 6 位码配对。
    const unauthorizedCalls: string[] = []
    const states: HostPairingState[] = []
    const clientHosts = await HostStore.load(tempDir(), log)
    const client = new HostClient({
      key: await generateKeyPair(),
      hosts: clientHosts,
      client: { kind: 'desktop', version: '0.1.56', platform: 'macOS 26' },
      name: () => 'MacBook',
      account: () => null,
      changed: () => {},
      pairing: (_id, state) => states.push(state),
      log,
      relay: {
        main: MAIN,
        token: () => null,
        ownRelay: () => ({ url: OWN, pin: null, key: ACCESS_KEY }),
        openSocket: relays.openSocket,
        fetchJson: relays.fetchJson,
        unauthorized: (tok) => unauthorizedCalls.push(tok),
      },
      timeoutMs: 15_000,
    })
    cleanups.push(() => client.stop())

    const discovered = await client.discover(null)
    expect(discovered).toEqual({
      state: 'ok',
      hosts: [
        {
          relayId,
          publicKey: base64(hostKey.publicKey),
          name: 'HomeNAS',
          platform: 'linux',
          ownRelay: OWN,
        },
      ],
    })

    client.pairDiscovered(1, relayId, null, 'MacBook Pro')
    await expect.poll(() => states.at(-1)?.state, POLL).toBe('compare')
    await expect.poll(() => events.length, POLL).toBe(1)
    const deviceStep = states.at(-1)!
    const hostEvent = events[0]!
    expect(deviceStep.state === 'compare' && hostEvent.request.state === 'confirm').toBe(true)
    if (deviceStep.state === 'compare' && hostEvent.request.state === 'confirm') {
      expect(deviceStep.code).toBe(hostEvent.request.code)
    }

    client.matchPairing(1, true)
    discovery.answer(1, true, 'MacBook')
    await expect.poll(() => states.at(-1)?.state, POLL).toBe('added')
    // 设备连接自建中继时严格不发令牌，官方中继零请求，且不会误触发 unauthorized。
    expect(relays.relay(OWN).deviceTokens).toEqual([null])
    expect(relays.relay(MAIN).sockets).toHaveLength(0)
    expect(unauthorizedCalls).toEqual([])
    expect(clientHosts.list()[0]?.relay?.own).toEqual({ url: OWN })
  })

  it.each(['after-hello', 'after-reveal'] as const)(
    'rejects a premature welcome (%s) before 6-digit code confirmation without saving the host',
    async (when) => {
      const relays = new FakeRelays()
      relays.accounts.set('host-token', 'account')
      relays.accounts.set('laptop-token', 'account')

      const hostKey = await generateKeyPair()
      const relayKey = await importRelayKey(await newRelaySeed())
      const relayId = await relayHostId(relayKey.publicKey)
      let peerClosed = false

      const acceptPremature = (transport: Transport): void => {
        let channel: Channel | null = null
        let stage: 'handshake' | 'commit' | 'reveal' | 'hello' | 'done' = 'handshake'
        let commit = ''
        let steps = Promise.resolve()

        const sendPrematureWelcome = async (): Promise<void> => {
          stage = 'done'
          const welcome: Welcome = {
            type: 'welcome',
            protocol: PROTOCOL_VERSION,
            host: { name: 'Untrusted', platform: 'darwin', version: '1.0.0' },
            features: [],
            role: 'owner',
            device: { id: '0123456789abcdef0123456789abcdef', name: 'Laptop' },
            terminal: false,
            addresses: [],
            relay: { id: relayId, urls: [MAIN] },
            account: 'account',
          }
          await channel?.send({ kind: 'json', value: welcome }).catch(() => {})
        }

        transport.onClose(() => {
          peerClosed = true
          stage = 'done'
        })

        transport.onMessage((frame) => {
          steps = steps.then(async () => {
            if (stage === 'done') return
            if (stage === 'handshake') {
              const responder = await Handshake.create({
                pattern: 'IK',
                role: 'responder',
                staticKey: hostKey,
                prologue: DISCOVER_PROLOGUE,
                accept: () => true,
              })
              await responder.readMessage(frame)
              const reply = await responder.writeMessage()
              const ciphers = await responder.split()
              channel = new Channel(ciphers, {
                write: (out) => transport.send(out),
                message: (msg) => {
                  if (msg.kind !== 'json') return
                  steps = steps.then(async () => {
                    if (stage === 'commit') {
                      const parsed = parsePairCommit(msg.value)
                      if (!parsed) return transport.close()
                      commit = parsed.commit
                      stage = 'reveal'
                      await channel?.send({
                        kind: 'json',
                        value: { type: 'pair-nonce', nonce: encodeRelayBytes(discoveryNonce()) },
                      })
                      return
                    }
                    if (stage === 'reveal') {
                      const parsed = parsePairReveal(msg.value)
                      const deviceNonce = parsed && decodeRelayBytes(parsed.nonce)
                      if (!deviceNonce || !(await revealMatches(commit, deviceNonce))) {
                        return transport.close()
                      }
                      if (when === 'after-reveal') {
                        await sendPrematureWelcome()
                        return
                      }
                      stage = 'hello'
                      return
                    }
                    if (stage === 'hello') {
                      if (!parseHello(msg.value)) return transport.close()
                      await sendPrematureWelcome()
                    }
                  })
                },
                end: () => transport.close(),
              })
              stage = 'commit'
              transport.send(reply)
              return
            }
            if (channel) await channel.receive(frame)
          })
        })
      }

      const relay = new RelayHost({
        main: MAIN,
        id: relayId,
        key: relayKey,
        openSocket: relays.openSocket,
        fetchInfo: relays.fetchInfo,
        accepted: (socket) => void webSocketTransport(socket, true).then(acceptPremature),
        profile: () => hostProfile(hostKey.publicKey, 'Untrusted', 'darwin'),
        changed: () => {},
        log,
      })
      relay.start()
      relay.setToken('host-token')
      relay.profileChanged()
      cleanups.push(() => relay.stop())
      await expect.poll(() => relays.relay(MAIN).hosts.get(relayId)?.profile, POLL).toBeTruthy()

      const states: HostPairingState[] = []
      const clientHosts = await HostStore.load(tempDir(), log)
      const client = new HostClient({
        key: await generateKeyPair(),
        hosts: clientHosts,
        client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
        name: () => 'Laptop',
        changed: () => {},
        pairing: (_, state) => states.push(state),
        log,
        relay: {
          main: MAIN,
          token: () => 'laptop-token',
          openSocket: relays.openSocket,
          fetchJson: relays.fetchJson,
        },
        timeoutMs: 15_000,
      })
      cleanups.push(() => client.stop())

      // Never call matchPairing(1, true): premature welcome must fail pairing and save nothing.
      client.pairDiscovered(1, relayId, null, 'MacBook Air')
      await expect.poll(() => states.at(-1), POLL).toEqual({ state: 'failed', reason: 'void' })
      await expect.poll(() => peerClosed, POLL).toBe(true)
      expect(states.some((state) => state.state === 'added')).toBe(false)
      expect(clientHosts.list()).toEqual([])
      expect(client.list()).toEqual([])
    },
  )
})
