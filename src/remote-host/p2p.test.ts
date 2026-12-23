// End-to-end WebRTC P2P integration tests using real `node-datachannel` on localhost:
// - Encrypted `p2p.*` signaling over official relay Control Lane -> `kettu-data` DataChannel ->
//   `Noise_IK` `role: 'data'` handshake -> `AcceptVia = 'p2p'` -> binary `rd/control` + `rd/video`
//   streaming with ZERO official relay video traffic.
// - Single `RTCPeerConnection` dual-channel sharing (`kettu` + `kettu-data`).
// - Strict Fail-Closed: when P2P fails, `HostClient` NEVER falls back to any official relay and
//   surfaces structured `restricted` + `p2pReason` diagnostics.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REMOTE_DESKTOP_PLUGIN_ID } from '@shared/native-plugins'
import type { PortChannel } from '@shared/port-channel'
import { PortRequestError } from '@shared/port-rpc'
import {
  encodeRemoteDesktopVideoFrame,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  RemoteDesktopVideoStreamDecoder,
} from '@shared/remote-desktop'
import { FakeRelays } from '@shared/remote/fake-relay'
import { generateKeyPair } from '@shared/remote/noise'
import {
  P2P_DATA_FEATURE,
  P2P_DATA_LABEL,
  P2P_FEATURE,
  P2P_LABEL,
  PeerAnswers,
  PeerOffer,
  type P2pChannelLabel,
  type P2pFailureReason,
  type P2pMessage,
  type PeerSystem,
  type RtcPeerConnection,
} from '@shared/remote/p2p'
import {
  DRAIN_FEATURE,
  importRelayKey,
  newRelaySeed,
  relayHostId,
  relayOrigin,
} from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import type { RankedRegion } from '@shared/remote/relay-regions'
import type { Transport } from '@shared/remote/transport'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import type { RemoteDesktopLanePortMessage } from '../main/remote-desktop/host-service'
import { ActivityLog } from './activity'
import { HostClient, type ClientRegions } from './client'
import { DataLaneRouter } from './data-lane'
import { bridgeRemoteDesktopDataLane } from './device-remote-desktop'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { loadPeers } from './peers'
import { RemoteServer, type AcceptVia } from './server'
import { memoryPorts } from './testing/memory'

const MAIN = 'https://relay.kettu.sh'
const REGIONAL = 'https://sg.relay.kettu.sh'
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function localPeerSystem(): Promise<PeerSystem & { peers: RtcPeerConnection[] }> {
  const create = await loadPeers(log)
  if (!create) throw new Error('node-datachannel failed to load on this host')
  const peers: RtcPeerConnection[] = []
  cleanups.push(() => {
    for (const pc of peers) {
      try {
        pc.close()
      } catch {
        // Ignore already-closed peer connections.
      }
    }
  })
  return {
    peers,
    stun: () => [],
    create: (config) => {
      const pc = create(config)
      peers.push(pc)
      return pc
    },
  }
}

async function setupOfficialRelayP2pEnv(options: { hostP2p: boolean; clientP2p: boolean }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-p2p-rd-'))
  const hostDir = path.join(dir, 'host')
  const clientDir = path.join(dir, 'client')
  const [devices, activity, hosts] = await Promise.all([
    DeviceStore.load(hostDir, log),
    ActivityLog.load(hostDir, log),
    HostStore.load(clientDir, log),
  ])
  const hostKey = await generateKeyPair()
  const deviceKey = await generateKeyPair()
  await devices.add({
    publicKey: base64(deviceKey.publicKey),
    name: 'Client Laptop',
    kind: 'desktop',
    platform: 'macOS',
    model: 'MacBook Pro',
  })

  const relaySeed = await newRelaySeed()
  const relayKey = await importRelayKey(relaySeed)
  const rId = await relayHostId(relayKey.publicKey)

  const relays = new FakeRelays()
  relays.accounts.set('tok-host', 'acc-1')
  relays.accounts.set('tok-device', 'acc-1')
  relays.relay(MAIN).features = [DRAIN_FEATURE]
  relays.relay(REGIONAL).features = [DRAIN_FEATURE]

  const hostPeers = options.hostP2p ? await localPeerSystem() : null
  const clientPeers = options.clientP2p ? await localPeerSystem() : null

  const router = new DataLaneRouter()
  const acceptedViaList: Array<'direct' | 'p2p' | 'relay'> = []
  const sampleFrame = encodeRemoteDesktopVideoFrame({
    kind: 'key',
    displayIndex: 0,
    cursorIncluded: false,
    hardwareEncoded: true,
    seq: 1,
    timestampUs: 16_667,
    width: 1920,
    height: 1080,
    payload: Uint8Array.of(0xde, 0xad, 0xbe, 0xef),
  })

  const offBridge = bridgeRemoteDesktopDataLane(
    router,
    async ({ via, channel }) => {
      acceptedViaList.push(via)
      const [remoteSide, mainSide] = memoryPorts()
      const typedMain = mainSide as PortChannel<RemoteDesktopLanePortMessage>
      typedMain.send({ type: 'lane.ack', ok: true })
      if (channel === REMOTE_DESKTOP_VIDEO_CHANNEL) {
        queueMicrotask(() => {
          typedMain.send({ type: 'lane.data', data: sampleFrame })
        })
      } else {
        typedMain.onMessage((raw) => {
          const msg = raw as RemoteDesktopLanePortMessage
          if (msg.type === 'lane.data') typedMain.send({ type: 'lane.data', data: msg.data })
        })
      }
      return remoteSide as PortChannel<RemoteDesktopLanePortMessage>
    },
    log,
  )

  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity,
    pairing: new PairingCodes({
      hostKey: hostKey.publicKey,
      addresses: () => [],
      send: () => {},
    }),
    host: { name: 'Studio Host', platform: process.platform, version: '1.0.0-test' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => {
      const [remoteEnd, agentEnd] = memoryPorts()
      agentEnd.onMessage(() => {})
      return remoteEnd
    },
    dataLaneRouter: router,
    peers: () => hostPeers,
    changed: () => {},
    log,
  })

  const mainOrigin = relayOrigin(MAIN)
  const relayHost = new RelayHost({
    id: rId,
    key: relayKey,
    main: MAIN,
    openSocket: relays.openSocket,
    fetchInfo: relays.fetchInfo,
    accepted: (socket, origin) => {
      const via: AcceptVia =
        mainOrigin !== null && relayOrigin(origin) === mainOrigin ? 'main-relay' : 'official-relay'
      void webSocketTransport(socket, true).then((transport) => server.accept(transport, via))
    },
    changed: () => {},
    log,
  })
  relayHost.setToken('tok-host')
  relayHost.setPlan([
    { id: 'main', url: MAIN },
    { id: 'sg', url: REGIONAL, bulk: true },
  ])
  relayHost.start()

  await vi.waitFor(() => {
    expect(relays.relay(MAIN).hosts.has(rId)).toBe(true)
    expect(relays.relay(REGIONAL).hosts.has(rId)).toBe(true)
  })

  const rankedList: RankedRegion[] = [
    { id: 'sg', url: REGIONAL, rtt: 25, bulk: true },
    { id: 'main', url: MAIN, rtt: 90 },
  ]
  const regions: ClientRegions = {
    hostRegions: async () => {},
    ranked: () => rankedList,
    rankedForData: () => ({ regions: rankedList, fallbackRateLimited: false }),
    regionBulk: (url) => url === REGIONAL,
    preferMessage: () => null,
    dialed: () => {},
    drained: () => {},
    allowed: (urls) => urls,
  }

  const knownHost = (await hosts.add({
    publicKey: base64(hostKey.publicKey),
    name: 'Studio Host',
    platform: process.platform,
    version: '1.0.0-test',
    addresses: [],
    relay: { id: rId, urls: [MAIN] },
    deviceName: 'Client Laptop',
  }))!

  const punchEvents: Array<{ opened: boolean; reason?: P2pFailureReason }> = []
  const client = new HostClient({
    key: deviceKey,
    hosts,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
    name: () => 'Client Laptop',
    changed: () => {},
    pairing: () => {},
    log,
    networkCheckMs: null,
    relay: {
      main: MAIN,
      token: () => 'tok-device',
      openSocket: relays.openSocket,
      regions,
    },
    peers: () => clientPeers,
    punched: (opened, reason) => punchEvents.push({ opened, ...(reason ? { reason } : {}) }),
    connect: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  client.start()

  cleanups.push(async () => {
    offBridge()
    await client.stop()
    relayHost.stop()
    await server.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })

  // Wait for Control Lane to come online over the official regional relay.
  await vi.waitFor(
    () => {
      const info = client.hostRouteInfo(knownHost.id)
      expect(info.online).toBe(true)
      expect(info.onOfficialRelay).toBe(true)
    },
    { timeout: 10_000 },
  )

  return {
    relays,
    client,
    knownHost,
    acceptedViaList,
    punchEvents,
  }
}

describe('Real WebRTC P2P DataChannel integration (node-datachannel)', () => {
  it('opens kettu and kettu-data channels over a single RTCPeerConnection', async () => {
    const [deviceSide, hostSide] = await Promise.all([localPeerSystem(), localPeerSystem()])
    let offer!: PeerOffer
    const accepted: Array<{ transport: Transport; label: P2pChannelLabel }> = []
    const firstAccepted = new Promise<Transport>((resolve) => {
      const answers = new PeerAnswers({
        system: hostSide,
        send: (msg) => queueMicrotask(() => offer.signal(msg)),
        accept: (transport, label) => {
          accepted.push({ transport, label })
          if (accepted.length === 1) resolve(transport)
        },
      })
      cleanups.push(() => answers.close())
      offer = new PeerOffer({
        system: deviceSide,
        label: P2P_LABEL,
        send: (msg: P2pMessage) => queueMicrotask(() => answers.signal(msg)),
      })
    })

    const [deviceCtrl, hostCtrl] = await Promise.all([offer.opened, firstAccepted])
    cleanups.push(() => {
      deviceCtrl.close()
      hostCtrl.close()
    })
    expect(accepted[0]!.label).toBe(P2P_LABEL)
    expect(offer.isReusable).toBe(true)

    // Open a second ordered DataChannel (`kettu-data`) on the EXACT same RTCPeerConnection!
    const deviceData = await offer.openChannel(P2P_DATA_LABEL)
    await vi.waitFor(() => expect(accepted).toHaveLength(2), { timeout: 10_000 })
    const hostData = accepted[1]!.transport
    cleanups.push(() => {
      deviceData.close()
      hostData.close()
    })
    expect(accepted[1]!.label).toBe(P2P_DATA_LABEL)
    expect(deviceSide.peers).toHaveLength(1)
    expect(hostSide.peers).toHaveLength(1)

    const got = new Promise<Uint8Array>((resolve) => {
      hostData.onMessage((bytes) => resolve(bytes))
    })
    deviceData.send(Uint8Array.of(9, 8, 7, 6))
    expect(Array.from(await got)).toEqual([9, 8, 7, 6])
  }, 15_000)

  it('punches P2P kettu-data over official relay Control Lane and streams binary rd/video with ZERO official relay video sockets', async () => {
    const env = await setupOfficialRelayP2pEnv({ hostP2p: true, clientP2p: true })
    const info = env.client.hostRouteInfo(env.knownHost.id)
    expect(info.supportsP2p).toBe(true)
    const conn = env.client.list().find((h) => h.id === env.knownHost.id)!.connection
    expect(conn.state === 'online' ? conn.features : []).toContain(P2P_FEATURE)
    expect(conn.state === 'online' ? conn.features : []).toContain(P2P_DATA_FEATURE)

    const mainSocketsBefore = env.relays.relay(MAIN).sockets.length
    const regionalSocketsBefore = env.relays.relay(REGIONAL).sockets.length

    // Open binary rd/control + rd/video -> triggers on-demand P2P over Control Lane!
    const openedControl = await env.client.openDataStreamWithLane(
      env.knownHost.id,
      {
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
      },
      { viewerId: 'rd_test_p2p', mode: 'control' },
    )
    expect(openedControl.lane.via).toEqual({ peer: true })
    expect(openedControl.lane.viaOfficialRelay).toBe(false)
    expect(openedControl.lane.viaMainRelay).toBe(false)
    expect(openedControl.lane.routeKind).toBe('p2p')

    const videoStream = await openedControl.lane.openStream(
      {
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
      },
      { viewerId: 'rd_test_p2p' },
    )

    // Verify raw 24-byte-header binary video packet arrives intact over WebRTC P2P!
    const decoder = new RemoteDesktopVideoStreamDecoder()
    const received = await new Promise<ReturnType<RemoteDesktopVideoStreamDecoder['push']>>(
      (resolve) => {
        videoStream.onData((chunk) => {
          videoStream.consume(chunk.byteLength)
          const res = decoder.push(chunk)
          if (!res.ok || res.packets.length > 0) resolve(res)
        })
      },
    )
    expect(received.ok).toBe(true)
    if (received.ok) {
      expect(received.packets[0]).toMatchObject({
        kind: 'key',
        seq: 1,
        width: 1920,
        height: 1080,
      })
      expect(Array.from(received.packets[0]!.payload)).toEqual([0xde, 0xad, 0xbe, 0xef])
    }

    // Zero new official relay sockets were opened for video!
    expect(env.relays.relay(MAIN).sockets.length).toBe(mainSocketsBefore)
    expect(env.relays.relay(REGIONAL).sockets.length).toBe(regionalSocketsBefore)
    expect(env.acceptedViaList).toEqual(['p2p', 'p2p'])
    expect(env.punchEvents).toEqual([{ opened: true }])

    await videoStream.cancel()
    await openedControl.stream.cancel()
  }, 20_000)

  it('fails closed with zero official relay fallback when P2P is unavailable on host', async () => {
    const env = await setupOfficialRelayP2pEnv({ hostP2p: false, clientP2p: true })
    const mainSocketsBefore = env.relays.relay(MAIN).sockets.length
    const regionalSocketsBefore = env.relays.relay(REGIONAL).sockets.length

    let caught: unknown = null
    try {
      await env.client.openDataStream(env.knownHost.id, {
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(PortRequestError)
    const portErr = caught as PortRequestError
    expect(portErr.code).toBe('restricted')
    expect(portErr.data).toMatchObject({
      officialRelayRestricted: true,
      p2pReason: 'unsupported',
    })
    expect(env.relays.relay(MAIN).sockets.length).toBe(mainSocketsBefore)
    expect(env.relays.relay(REGIONAL).sockets.length).toBe(regionalSocketsBefore)
  }, 15_000)
})
