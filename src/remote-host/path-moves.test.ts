// This computer as a device moving its session between paths: from the relay to a direct address
// once the host is reachable there, keeping the relay on standby, and back to the standby once the
// direct path goes; and between relay regions, to a faster one and off one that drains. Nothing
// the host sent is lost or repeated, and no drop shows meanwhile.

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeRelays } from '@shared/remote/fake-relay'
import type { HostAdminEvent } from '@shared/remote/host-admin'
import type { HostConnection } from '@shared/remote/hosts'
import { generateKeyPair } from '@shared/remote/noise'
import type { DirectAddress } from '@shared/remote/protocol'
import type { RelayRegion } from '@shared/remote/relay'
import { hello, HostLink, type LinkRoute, type LinkState } from '@shared/remote/link'
import { importRelayKey, newRelaySeed, relayHostId } from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import type { Transport } from '@shared/remote/transport'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import { ActivityLog } from './activity'
import { HostClient, type ClientRegions } from './client'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { hangingTransports, memoryPorts, memoryTransports } from './testing/memory'

const MAIN = 'https://relay.test'
const HK = 'https://hk-1.relay.test'
const LAN: DirectAddress = { host: '192.168.1.8', port: 47821 }
const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

// The links go by measured round trips and by silences, so on a busy machine real time would make a
// fast route look slow and a live connection silent. The clock here is fake and moves on by itself,
// 1 ms at a time and no faster than real time, once the work under way had its turn: what a test
// makes late is all the lateness the links see. `expect.poll` still waits in real time.
const realTimeout = globalThis.setTimeout
let stopClock = async (): Promise<void> => {}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  })
  let running = true
  const ticking = (async () => {
    while (running) {
      await new Promise<void>((resolve) => realTimeout(resolve, 1))
      // The channels' encryption runs on the thread pool in turn, so this ends after what they began.
      await crypto.subtle.digest('SHA-256', new Uint8Array(1))
      await vi.advanceTimersByTimeAsync(1)
    }
  })()
  stopClock = async () => {
    running = false
    await ticking
    vi.useRealTimers()
  }
})

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  } finally {
    await stopClock()
  }
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-path-moves-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The host hears what comes through the relay `ms` late, as a relay far away; sends `sendMs`. */
function late(transport: Transport, ms: number, sendMs = 0): Transport {
  return {
    ...transport,
    ...(sendMs > 0
      ? { send: (message: Uint8Array) => void setTimeout(() => transport.send(message), sendMs) }
      : {}),
    onMessage: (listener) =>
      transport.onMessage((message) => void setTimeout(() => listener(message), ms)),
    onClose: (listener) => transport.onClose(() => void setTimeout(listener, ms)),
  }
}

/**
 * A host on the relay at MAIN, which it hears through 250 ms late and sends through `sendsLate` ms
 * late, and with `regions` also on HK, which it hears at once; the device then ranks both, MAIN
 * first.
 */
async function setup({ regions = false, sendsLate = 0 } = {}) {
  const relays = new FakeRelays()
  relays.accounts.set('host-token', 'account')
  relays.accounts.set('laptop-token', 'account')

  const hostDir = tempDir()
  const hostKey = await generateKeyPair()
  const laptopKey = await generateKeyPair()
  const relayKey = await importRelayKey(await newRelaySeed())
  const relayId = await relayHostId(relayKey.publicKey)
  const devices = await DeviceStore.load(hostDir, log)
  await devices.add({
    publicKey: Buffer.from(laptopKey.publicKey).toString('base64'),
    name: 'Laptop',
    kind: 'desktop',
    platform: 'darwin',
    model: '',
  })
  const server: RemoteServer = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity: await ActivityLog.load(hostDir, log),
    pairing: new PairingCodes({ hostKey: hostKey.publicKey, addresses: () => [], send: () => {} }),
    discovery: new DiscoveryRequests({ send: () => {} }),
    host: { name: 'Studio', platform: 'darwin', version: '0.0.0-test' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    relay: () => ({ id: relayId, urls: [MAIN] }),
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
        server.accept(
          socket.url.startsWith(HK.replace('https', 'wss'))
            ? transport
            : late(transport, 250, sendsLate),
          'official-relay',
        ),
      ),
    profile: () => null,
    changed: () => {},
    log,
  })
  const plan: RelayRegion[] = [
    { id: 'main', url: MAIN },
    { id: 'hk-1', url: HK },
  ]
  if (regions) relay.setPlan(plan)
  relay.start()
  relay.setToken('host-token')
  cleanups.push(async () => {
    relay.stop()
    await server.stop('stopping')
  })

  // The host's address on the network this computer may join, and its connections there.
  // With `cut`, the direct path goes as soon as the session is on it, before the standby notice.
  // With `stops`, the host stops there once the handshake is done and answers no hello, until `wake`.
  const lan = {
    up: false,
    cut: false,
    cuts: 0,
    ends: [] as Transport[],
    stops: false,
    wake: null as (() => void) | null,
  }
  const hosts = await HostStore.load(tempDir(), log)
  const host = (await hosts.add({
    publicKey: Buffer.from(hostKey.publicKey).toString('base64'),
    name: 'Studio',
    platform: 'darwin',
    version: '0.0.0-test',
    addresses: [],
    deviceName: 'Laptop',
    relay: { id: relayId, urls: [MAIN] },
  }))!
  // What reached main, and every connection state the host had.
  const main: unknown[] = []
  const states: HostConnection['state'][] = []
  const client: HostClient = new HostClient({
    key: laptopKey,
    hosts,
    client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
    name: () => 'Laptop',
    openMainPort: async () => {
      const [ours, theirs] = memoryPorts()
      theirs.onMessage((message) => main.push(message))
      return ours
    },
    changed: () => {
      const state = client.list()[0]?.connection.state
      if (state && state !== states.at(-1)) states.push(state)
      if (lan.cut && via() === 'direct') {
        lan.up = false
        lan.cuts++
        for (const end of lan.ends) end.close()
      }
    },
    pairing: () => {},
    log,
    connect: async (address) => {
      if (!lan.up || address.host !== LAN.host) throw new Error('No route to the host')
      if (lan.stops) {
        const { device, host: hostEnd, hang, wake } = hangingTransports()
        let sent = 0
        server.accept(hostEnd)
        return {
          ...device,
          send: (message) => {
            // The handshake is the first message, the hello the second.
            if (++sent === 2) {
              hang()
              lan.wake = wake
            }
            device.send(message)
          },
        }
      }
      const [deviceEnd, hostEnd] = memoryTransports()
      lan.ends.push(hostEnd)
      server.accept(hostEnd)
      return deviceEnd
    },
    relay: {
      main: MAIN,
      token: () => 'laptop-token',
      openSocket: relays.openSocket,
      fetchJson: relays.fetchJson,
      ...(regions ? { regions: deviceRegions(plan) } : {}),
    },
    timeoutMs: 5000,
    networkCheckMs: null,
    compareAfterMs: 50,
    welcomeTimeoutMs: 1000,
  })
  cleanups.push(() => client.stop())
  await expect.poll(() => relays.relay(MAIN).hosts.has(relayId), { timeout: 15_000 }).toBe(true)
  if (regions) {
    await expect.poll(() => relays.relay(HK).hosts.has(relayId), { timeout: 15_000 }).toBe(true)
  }

  const connection = () => client.list().find((known) => known.id === host.id)!.connection
  const via = (): string => {
    const current = connection()
    if (current.state !== 'online') return current.state
    return 'relay' in current ? 'relay' : 'direct'
  }
  const events = (): number[] =>
    main
      .filter((message) => (message as { type?: unknown }).type === 'event')
      .map((message) => (message as { event: { n: number } }).event.n)
  return { relays, server, client, lan, via, connection, events, states }
}

/** The device's regions: the host's in the plan's order, by their round trips unknown. */
function deviceRegions(plan: RelayRegion[]): ClientRegions {
  const names: Record<string, string> = { [MAIN]: 'Main', [HK]: 'Hong Kong' }
  return {
    hostRegions: async () => {},
    ranked: () => plan.map((region) => ({ ...region, rtt: null })),
    preferMessage: () => null,
    dialed: () => {},
    drained: () => {},
    allowed: (urls) => urls,
    regionName: (url) => names[url] ?? null,
  }
}

describe('a device moving its session between paths', () => {
  it(
    'moves to the direct path and back to the relay standby, losing and repeating nothing',
    {
      timeout: 60_000,
    },
    async () => {
      const t = await setup()
      t.client.start()
      await expect.poll(t.via, { timeout: 15_000 }).toBe('relay')

      // The host keeps sending while the session moves under it.
      let sent = 0
      const sending = setInterval(() => {
        t.server.adminEvent({ type: 'test', n: ++sent } as unknown as HostAdminEvent, null)
      }, 3)
      cleanups.push(() => clearInterval(sending))
      await expect.poll(() => t.events().length, { timeout: 15_000 }).toBeGreaterThan(5)

      // This computer joins the host's network.
      t.lan.up = true
      t.server.setAddresses([LAN])
      t.client.resume()
      await expect.poll(t.via, { timeout: 15_000 }).toBe('direct')
      const moved = sent
      await expect.poll(() => t.events().length, { timeout: 15_000 }).toBeGreaterThan(moved + 5)

      // It leaves it: the direct path goes, and the relay standby takes the session over.
      t.lan.up = false
      for (const end of t.lan.ends) end.close()
      await expect.poll(t.via, { timeout: 15_000 }).toBe('relay')
      const back = sent
      await expect.poll(() => t.events().length, { timeout: 15_000 }).toBeGreaterThan(back + 5)

      clearInterval(sending)
      const last = sent
      await expect.poll(() => t.events().at(-1), { timeout: 15_000 }).toBe(last)
      expect(t.events()).toEqual(Array.from({ length: last }, (_, i) => i + 1))
      // Online throughout: no move or promotion showed a drop.
      expect(t.states).toEqual(['online'])
    },
  )

  it(
    'takes the session back on the relay when the direct path goes before it is the standby',
    { timeout: 60_000 },
    async () => {
      // The relay is far both ways, so its standby notice comes well after the direct welcome.
      const t = await setup({ sendsLate: 120 })
      t.client.start()
      await expect.poll(t.via, { timeout: 15_000 }).toBe('relay')

      let sent = 0
      const sending = setInterval(() => {
        t.server.adminEvent({ type: 'test', n: ++sent } as unknown as HostAdminEvent, null)
      }, 3)
      cleanups.push(() => clearInterval(sending))
      await expect.poll(() => t.events().length, { timeout: 15_000 }).toBeGreaterThan(5)

      // The session moves to the direct path, which goes before the relay hears it is the standby.
      t.lan.cut = true
      t.lan.up = true
      t.server.setAddresses([LAN])
      t.client.resume()
      await expect.poll(() => t.lan.cuts, { timeout: 15_000 }).toBeGreaterThan(0)
      await expect.poll(t.via, { timeout: 15_000 }).toBe('relay')
      const back = sent
      await expect.poll(() => t.events().length, { timeout: 15_000 }).toBeGreaterThan(back + 5)

      clearInterval(sending)
      const last = sent
      await expect.poll(() => t.events().at(-1), { timeout: 15_000 }).toBe(last)
      expect(t.events()).toEqual(Array.from({ length: last }, (_, i) => i + 1))
      expect(t.states).toEqual(['online'])
    },
  )

  it(
    'takes the session back on the relay when the host stops before its welcome on the direct path',
    { timeout: 60_000 },
    async () => {
      const t = await setup()
      t.client.start()
      await expect.poll(t.via, { timeout: 15_000 }).toBe('relay')

      let sent = 0
      const sending = setInterval(() => {
        t.server.adminEvent({ type: 'test', n: ++sent } as unknown as HostAdminEvent, null)
      }, 3)
      cleanups.push(() => clearInterval(sending))
      await expect.poll(() => t.events().length, { timeout: 15_000 }).toBeGreaterThan(5)

      t.lan.stops = true
      t.lan.up = true
      t.server.setAddresses([LAN])
      t.client.resume()
      await expect.poll(() => t.lan.wake, { timeout: 15_000 }).not.toBeNull()
      t.lan.up = false
      // Its end of the connection does not close either, which the device must not wait for.
      const stopped = sent
      await expect.poll(() => t.events().length, { timeout: 15_000 }).toBeGreaterThan(stopped + 5)
      expect(t.via()).toBe('relay')

      // It goes on and reads the hello of the connection the device gave up.
      t.lan.wake!()
      const woken = sent
      await expect.poll(() => sent, { timeout: 15_000 }).toBeGreaterThan(woken + 300)

      clearInterval(sending)
      const last = sent
      await expect.poll(() => t.events().at(-1), { timeout: 15_000 }).toBe(last)
      expect(t.events()).toEqual(Array.from({ length: last }, (_, i) => i + 1))
      expect(t.via()).toBe('relay')
    },
  )

  it(
    'moves to a faster relay region, and off one that drains, losing and repeating nothing',
    { timeout: 60_000 },
    async () => {
      const t = await setup({ regions: true })
      t.client.start()
      await expect.poll(() => t.connection(), { timeout: 15_000 }).toMatchObject({ relay: MAIN })
      expect(t.connection()).toMatchObject({ region: 'Main' })

      let sent = 0
      const sending = setInterval(() => {
        t.server.adminEvent({ type: 'test', n: ++sent } as unknown as HostAdminEvent, null)
      }, 3)
      cleanups.push(() => clearInterval(sending))
      await expect.poll(() => t.events().length, { timeout: 15_000 }).toBeGreaterThan(5)

      // The regions were timed again: the device tries the other and moves to it, being faster.
      t.client.regionsChanged(false)
      await expect.poll(() => t.connection(), { timeout: 15_000 }).toMatchObject({ relay: HK })
      expect(t.connection()).toMatchObject({ region: 'Hong Kong' })
      const moved = sent
      await expect.poll(() => t.events().length, { timeout: 15_000 }).toBeGreaterThan(moved + 5)

      // That region drains: the session moves back rather than reconnecting.
      t.relays.relay(HK).drain()
      await expect.poll(() => t.connection(), { timeout: 15_000 }).toMatchObject({ relay: MAIN })
      const back = sent
      await expect.poll(() => t.events().length, { timeout: 15_000 }).toBeGreaterThan(back + 5)

      clearInterval(sending)
      const last = sent
      await expect.poll(() => t.events().at(-1), { timeout: 15_000 }).toBe(last)
      expect(t.events()).toEqual(Array.from({ length: last }, (_, i) => i + 1))
      expect(t.states).toEqual(['online'])
    },
  )

  it(
    'avoids reconnecting into a just-dropped low-RTT relay and moves off a penalized low-RTT relay onto a higher-RTT healthy backup',
    { timeout: 60_000 },
    async () => {
      const relays = new FakeRelays()
      relays.accounts.set('host-token', 'account')
      relays.accounts.set('laptop-token', 'account')

      const hostDir = tempDir()
      const hostKey = await generateKeyPair()
      const laptopKey = await generateKeyPair()
      const relayKey = await importRelayKey(await newRelaySeed())
      const relayId = await relayHostId(relayKey.publicKey)
      const devices = await DeviceStore.load(hostDir, log)
      await devices.add({
        publicKey: Buffer.from(laptopKey.publicKey).toString('base64'),
        name: 'Laptop',
        kind: 'desktop',
        platform: 'darwin',
        model: '',
      })
      const server = new RemoteServer({
        staticKey: hostKey,
        devices,
        activity: await ActivityLog.load(hostDir, log),
        pairing: new PairingCodes({
          hostKey: hostKey.publicKey,
          addresses: () => [],
          send: () => {},
        }),
        discovery: new DiscoveryRequests({ send: () => {} }),
        host: { name: 'Studio', platform: 'darwin', version: '0.0.0-test' },
        uploads: path.join(hostDir, 'uploads'),
        openAgentPort: async () => memoryPorts()[0],
        relay: () => ({ id: relayId, urls: [MAIN, HK] }),
        changed: () => {},
        log,
      })

      const serverTransports = new Map<string, Transport[]>()
      const relay = new RelayHost({
        main: MAIN,
        id: relayId,
        key: relayKey,
        openSocket: relays.openSocket,
        fetchInfo: relays.fetchInfo,
        accepted: (socket, origin) =>
          void webSocketTransport(socket, true).then((transport) => {
            const list = serverTransports.get(origin) ?? []
            list.push(transport)
            serverTransports.set(origin, list)
            // HK is fast (10ms) and MAIN is a slower overseas backup (40ms).
            server.accept(
              origin === HK ? late(transport, 10) : late(transport, 40),
              'official-relay',
            )
          }),
        profile: () => null,
        changed: () => {},
        log,
      })
      relay.setPlan([
        { id: 'main', url: MAIN },
        { id: 'hk-1', url: HK },
      ])
      relay.start()
      relay.setToken('host-token')
      cleanups.push(async () => {
        relay.stop()
        await server.stop('stopping')
      })
      await expect.poll(() => relays.relay(MAIN).hosts.has(relayId), { timeout: 15_000 }).toBe(true)
      await expect.poll(() => relays.relay(HK).hosts.has(relayId), { timeout: 15_000 }).toBe(true)

      let hkPenalty = 0
      const regions: ClientRegions = {
        hostRegions: async () => {},
        ranked: () => [
          { id: 'hk-1', url: HK, rtt: 20, penaltyMs: hkPenalty },
          { id: 'main', url: MAIN, rtt: 140, penaltyMs: 0 },
        ],
        preferMessage: () => null,
        dialed: () => {},
        drained: () => {},
        allowed: (urls) => urls,
        regionPenalty: (url) => (url === HK ? hkPenalty : 0),
        regionName: (url) => (url === HK ? 'Hong Kong' : 'Main'),
      }

      const hosts = await HostStore.load(tempDir(), log)
      const host = (await hosts.add({
        publicKey: Buffer.from(hostKey.publicKey).toString('base64'),
        name: 'Studio',
        platform: 'darwin',
        version: '0.0.0-test',
        addresses: [],
        deviceName: 'Laptop',
        relay: { id: relayId, urls: [MAIN, HK] },
      }))!
      const client = new HostClient({
        key: laptopKey,
        hosts,
        client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
        name: () => 'Laptop',
        openMainPort: async () => memoryPorts()[0],
        changed: () => {},
        pairing: () => {},
        log,
        connect: async () => {
          throw new Error('No direct route')
        },
        relay: {
          main: MAIN,
          token: () => 'laptop-token',
          openSocket: relays.openSocket,
          fetchJson: relays.fetchJson,
          regions,
        },
        retryDelay: () => 20,
        timeoutMs: 5_000,
        networkCheckMs: null,
        compareAfterMs: 30,
      })
      cleanups.push(() => client.stop())
      const connection = () => client.list().find((known) => known.id === host.id)!.connection

      // 1. Starts on fast HK (20ms).
      client.start()
      await expect
        .poll(connection, { timeout: 15_000 })
        .toMatchObject({ state: 'online', relay: HK })

      // 2. HK gets server load penaltyMs = 400: regionCandidates must NOT filter out higher-RTT
      // healthy MAIN (140ms), and background compare smoothly moves onto MAIN.
      hkPenalty = 400
      client.regionsChanged(false)
      await expect
        .poll(connection, { timeout: 15_000 })
        .toMatchObject({ state: 'online', relay: MAIN })

      // 3. Clear HK penalty and drop MAIN abruptly: MAIN enters 90s drop cooldown, so reconnect
      // immediately dials healthy HK instead of looping back onto MAIN.
      hkPenalty = 0
      for (const tr of serverTransports.get(MAIN) ?? []) tr.close()
      await expect
        .poll(connection, { timeout: 15_000 })
        .toMatchObject({ state: 'online', relay: HK })
    },
  )

  it(
    'moves seamlessly via early background compare when a waiting relay request goes silent',
    { timeout: 60_000 },
    async () => {
      const relays = new FakeRelays()
      relays.accounts.set('host-token', 'account')
      relays.accounts.set('laptop-token', 'account')

      const hostDir = tempDir()
      const hostKey = await generateKeyPair()
      const laptopKey = await generateKeyPair()
      const relayKey = await importRelayKey(await newRelaySeed())
      const relayId = await relayHostId(relayKey.publicKey)
      const devices = await DeviceStore.load(hostDir, log)
      await devices.add({
        publicKey: Buffer.from(laptopKey.publicKey).toString('base64'),
        name: 'Laptop',
        kind: 'desktop',
        platform: 'darwin',
        model: '',
      })
      const [agentOurs, agentTheirs] = memoryPorts()
      agentTheirs.onMessage((message) => {
        const req = message as { type?: unknown; id?: unknown }
        if (req.type === 'request' && typeof req.id === 'number') {
          agentTheirs.send({ type: 'response', id: req.id, result: { ok: true } })
        }
      })
      const server = new RemoteServer({
        staticKey: hostKey,
        devices,
        activity: await ActivityLog.load(hostDir, log),
        pairing: new PairingCodes({
          hostKey: hostKey.publicKey,
          addresses: () => [],
          send: () => {},
        }),
        discovery: new DiscoveryRequests({ send: () => {} }),
        host: { name: 'Studio', platform: 'darwin', version: '0.0.0-test' },
        uploads: path.join(hostDir, 'uploads'),
        openAgentPort: async () => agentOurs,
        relay: () => ({ id: relayId, urls: [MAIN, HK] }),
        changed: () => {},
        log,
      })

      let blackholeHk = false
      const wrapHk = (inner: Transport): Transport => ({
        ...inner,
        send: (data) => {
          if (!blackholeHk) inner.send(data)
        },
        onMessage: (listener) =>
          inner.onMessage((data) => {
            if (!blackholeHk) listener(data)
          }),
      })
      const relay = new RelayHost({
        main: MAIN,
        id: relayId,
        key: relayKey,
        openSocket: relays.openSocket,
        fetchInfo: relays.fetchInfo,
        accepted: (socket, origin) =>
          void webSocketTransport(socket, true).then((transport) =>
            server.accept(
              origin === HK ? wrapHk(transport) : late(transport, 30),
              'official-relay',
            ),
          ),
        profile: () => null,
        changed: () => {},
        log,
      })
      relay.setPlan([
        { id: 'main', url: MAIN },
        { id: 'hk-1', url: HK },
      ])
      relay.start()
      relay.setToken('host-token')
      cleanups.push(async () => {
        relay.stop()
        await server.stop('stopping')
      })
      await expect.poll(() => relays.relay(MAIN).hosts.has(relayId), { timeout: 15_000 }).toBe(true)
      await expect.poll(() => relays.relay(HK).hosts.has(relayId), { timeout: 15_000 }).toBe(true)

      const hosts = await HostStore.load(tempDir(), log)
      const host = (await hosts.add({
        publicKey: Buffer.from(hostKey.publicKey).toString('base64'),
        name: 'Studio',
        platform: 'darwin',
        version: '0.0.0-test',
        addresses: [],
        deviceName: 'Laptop',
        relay: { id: relayId, urls: [MAIN, HK] },
      }))!
      const states: HostConnection['state'][] = []
      const [mainOurs, mainTheirs] = memoryPorts()
      const responses: unknown[] = []
      mainTheirs.onMessage((msg) => responses.push(msg))
      const client: HostClient = new HostClient({
        key: laptopKey,
        hosts,
        client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
        name: () => 'Laptop',
        openMainPort: async () => mainOurs,
        changed: () => {
          const state = client.list()[0]?.connection.state
          if (state && state !== states.at(-1)) states.push(state)
        },
        pairing: () => {},
        log,
        connect: async () => {
          throw new Error('No direct route')
        },
        relay: {
          main: MAIN,
          token: () => 'laptop-token',
          openSocket: relays.openSocket,
          fetchJson: relays.fetchJson,
          regions: {
            hostRegions: async () => {},
            ranked: () => [
              { id: 'hk-1', url: HK, rtt: 10, penaltyMs: 0 },
              { id: 'main', url: MAIN, rtt: 120, penaltyMs: 0 },
            ],
            preferMessage: () => null,
            dialed: () => {},
            drained: () => {},
            allowed: (urls) => urls,
          },
        },
        // Accelerated two-tier timings: 60ms quiet -> ping -> +50ms early compare -> +10s hard drop.
        keepalive: {
          quietMs: 60_000,
          answerMs: 60_000,
          waitingQuietMs: 60,
          waitingEarlyCompareMs: 50,
          waitingAnswerMs: 10_000,
        },
        timeoutMs: 5_000,
        networkCheckMs: null,
        compareAfterMs: 60_000,
      })
      cleanups.push(() => client.stop())
      const connection = () => client.list().find((known) => known.id === host.id)!.connection

      client.start()
      await expect
        .poll(connection, { timeout: 15_000 })
        .toMatchObject({ state: 'online', relay: HK })

      // Blackhole HK and send a request: early compare triggers at 60+50=110ms (well before 560ms
      // hard drop), smoothly moves onto MAIN, and delivers the request answer without dropping online.
      blackholeHk = true
      mainTheirs.send({ type: 'request', id: 1, method: 'ping.test', params: {} })
      await expect
        .poll(connection, { timeout: 15_000 })
        .toMatchObject({ state: 'online', relay: MAIN })
      await expect
        .poll(() => responses.some((m) => (m as { type?: unknown; id?: unknown }).id === 1), {
          timeout: 15_000,
        })
        .toBe(true)
      expect(states).toEqual(['online'])
    },
  )
})

describe("the web client's link moving between relay regions", () => {
  it(
    'moves to a faster route, and off one that drains, losing and repeating nothing',
    { timeout: 60_000 },
    async () => {
      const hostDir = tempDir()
      const hostKey = await generateKeyPair()
      const browserKey = await generateKeyPair()
      const devices = await DeviceStore.load(hostDir, log)
      await devices.add({
        publicKey: Buffer.from(browserKey.publicKey).toString('base64'),
        name: 'Browser',
        kind: 'web',
        platform: 'darwin',
        model: '',
      })
      const server = new RemoteServer({
        staticKey: hostKey,
        devices,
        activity: await ActivityLog.load(hostDir, log),
        pairing: new PairingCodes({
          hostKey: hostKey.publicKey,
          addresses: () => [],
          send: () => {},
        }),
        host: { name: 'Studio', platform: 'darwin', version: '0.0.0-test' },
        uploads: path.join(hostDir, 'uploads'),
        openAgentPort: async () => memoryPorts()[0],
        changed: () => {},
        log,
      })
      cleanups.push(() => server.stop('stopping'))

      // Two regions: the slow one's host side hears 250 ms late, the fast one is down at first.
      const dials = { slow: 0, fast: 0 }
      let fastUp = false
      const route = (key: 'slow' | 'fast'): LinkRoute => ({
        key: `relay ${key}`,
        relay: true,
        dial: async () => {
          if (key === 'fast' && !fastUp) throw new Error('The region is down')
          dials[key]++
          const [deviceEnd, hostEnd] = memoryTransports()
          server.accept(key === 'slow' ? late(hostEnd, 250) : hostEnd, 'official-relay')
          return deviceEnd
        },
      })
      let on: string | null = null
      const link = new HostLink({
        dial: route('slow').dial,
        routes: () => [route('slow'), route('fast')],
        hostKey: hostKey.publicKey,
        key: browserKey,
        hello: hello({ kind: 'web', version: '1.0.0', platform: 'Chrome' }),
        onRoute: (current) => (on = current?.key ?? null),
      })
      cleanups.push(() => link.stop())
      const states: LinkState['kind'][] = []
      link.onState((state) => {
        if (state.kind !== states.at(-1)) states.push(state.kind)
      })
      const events: number[] = []
      link.onHostEvent((event) => events.push((event as { n: number }).n))
      link.start()
      await expect.poll(() => link.state.kind, { timeout: 15_000 }).toBe('connected')
      expect(dials).toEqual({ slow: 1, fast: 0 })

      let sent = 0
      const sending = setInterval(() => {
        server.adminEvent({ type: 'test', n: ++sent } as unknown as HostAdminEvent, null)
      }, 3)
      cleanups.push(() => clearInterval(sending))
      await expect.poll(() => events.length, { timeout: 15_000 }).toBeGreaterThan(5)

      // The fast region comes up and the network changed: the link moves there.
      fastUp = true
      link.wake()
      // Its dial only times the route; the session is on it once the host welcomed it there.
      await expect.poll(() => on, { timeout: 15_000 }).toBe('relay fast')
      expect(dials).toEqual({ slow: 1, fast: 1 })
      const moved = sent
      await expect.poll(() => events.length, { timeout: 15_000 }).toBeGreaterThan(moved + 5)

      // It drains: the link moves back to the slow one instead of leaving and reconnecting.
      let left = false
      link.drained('relay fast', () => (left = true))
      await expect.poll(() => on, { timeout: 15_000 }).toBe('relay slow')
      expect(dials).toEqual({ slow: 2, fast: 1 })
      const back = sent
      await expect.poll(() => events.length, { timeout: 15_000 }).toBeGreaterThan(back + 5)

      clearInterval(sending)
      const last = sent
      await expect.poll(() => events.at(-1), { timeout: 15_000 }).toBe(last)
      expect(events).toEqual(Array.from({ length: last }, (_, i) => i + 1))
      expect(left).toBe(false)
      // Connected once and throughout: neither move showed a drop.
      expect(states).toEqual(['connecting', 'connected'])
    },
  )

  it(
    'compares once for pings that keep coming back slow, and at once when woken',
    { timeout: 60_000 },
    async () => {
      // Drive the fake clock explicitly in 1 ms async steps instead of relying on Vitest's
      // `expect.poll` (which synchronously calls `vi.advanceTimersByTime(50)` on each retry and
      // can jump past WebCrypto encryption or the keepalive answer window on busy CI runners).
      await stopClock()
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      })
      const advanceUntil = async (
        predicate: () => boolean,
        maxFakeMs = 30_000,
        label = 'condition',
      ): Promise<void> => {
        for (let elapsed = 0; elapsed <= maxFakeMs; elapsed++) {
          if (predicate()) return
          await crypto.subtle.digest('SHA-256', new Uint8Array(1))
          await vi.advanceTimersByTimeAsync(1)
        }
        throw new Error(`Timed out waiting for ${label} within ${maxFakeMs} ms of fake time`)
      }

      const hostDir = tempDir()
      const hostKey = await generateKeyPair()
      const browserKey = await generateKeyPair()
      const devices = await DeviceStore.load(hostDir, log)
      await devices.add({
        publicKey: Buffer.from(browserKey.publicKey).toString('base64'),
        name: 'Browser',
        kind: 'web',
        platform: 'darwin',
        model: '',
      })
      const server = new RemoteServer({
        staticKey: hostKey,
        devices,
        activity: await ActivityLog.load(hostDir, log),
        pairing: new PairingCodes({
          hostKey: hostKey.publicKey,
          addresses: () => [],
          send: () => {},
        }),
        host: { name: 'Studio', platform: 'darwin', version: '0.0.0-test' },
        uploads: path.join(hostDir, 'uploads'),
        openAgentPort: async () => memoryPorts()[0],
        changed: () => {},
        log,
      })
      cleanups.push(() => server.stop('stopping'))

      // Baseline pings take ~12 ms (10 ms + 2 ms transport) so a single scheduler tick never looks
      // like 2x RTT; once jittering, every other message comes 120 ms late (far above 2x median
      // while staying well under the 500 ms keepalive answerMs budget).
      const jitter = { on: false, baseline: 0, heard: 0, slow: 0, slowDone: 0 }
      const jittery = (transport: Transport): Transport => ({
        ...transport,
        onMessage: (listener) => {
          let queue = Promise.resolve()
          return transport.onMessage((message) => {
            const slow = jitter.on && ++jitter.heard % 2 === 0
            const wait = slow ? 120 : 10
            if (slow) jitter.slow++
            else if (!jitter.on) jitter.baseline++
            queue = queue
              .then(() => new Promise<void>((done) => setTimeout(done, wait)))
              .then(() => {
                if (slow) jitter.slowDone++
                listener(message)
              })
          })
        },
      })
      // Connecting and every comparison try the other route, which is down.
      const tries = { other: 0 }
      const states: LinkState['kind'][] = []
      const link = new HostLink({
        dial: async () => {
          const [deviceEnd, hostEnd] = memoryTransports()
          server.accept(jittery(hostEnd), 'official-relay')
          return deviceEnd
        },
        routes: () => [
          {
            key: 'relay here',
            relay: true,
            dial: async () => {
              const [deviceEnd, hostEnd] = memoryTransports()
              server.accept(jittery(hostEnd), 'official-relay')
              return deviceEnd
            },
          },
          {
            key: 'relay there',
            relay: true,
            dial: async () => {
              tries.other++
              throw new Error('The region is down')
            },
          },
        ],
        hostKey: hostKey.publicKey,
        key: browserKey,
        hello: hello({ kind: 'web', version: '1.0.0', platform: 'Chrome' }),
        keepalive: { quietMs: 25, answerMs: 500 },
      })
      link.onState((state) => {
        if (state.kind !== states.at(-1)) states.push(state.kind)
      })
      cleanups.push(() => link.stop())
      link.start()
      await advanceUntil(() => link.state.kind === 'connected', 5_000, 'connected')
      const dialed = tries.other
      const compared = (): number => tries.other - dialed
      // A few quick pings first, so the route has a median to be slower than.
      await advanceUntil(() => jitter.baseline >= 5, 10_000, 'baseline pings')
      expect(compared()).toBe(0)

      // However many come back slow, the routes are compared once within the gap.
      jitter.on = true
      await advanceUntil(() => jitter.slowDone >= 5, 15_000, 'slow pings')
      await advanceUntil(() => compared() === 1, 5_000, 'first slow comparison')
      const slowAfterFirstCompare = jitter.slowDone
      await advanceUntil(
        () => jitter.slowDone >= slowAfterFirstCompare + 2,
        10_000,
        'additional slow pings within gap',
      )
      expect(compared()).toBe(1)

      // Coming to the front compares at once, however soon after the last comparison.
      link.wake()
      await advanceUntil(() => compared() === 2, 5_000, 'wake comparison')
      expect(link.state.kind).toBe('connected')

      // So does the route failing: it drains, and with nowhere to move the link leaves it.
      let left = false
      link.drained('relay here', () => (left = true))
      await advanceUntil(() => compared() === 3, 5_000, 'drained comparison')
      await advanceUntil(() => left, 5_000, 'drained callback')
      expect(states).toEqual(['connecting', 'connected'])
    },
  )
})
