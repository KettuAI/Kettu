// End-to-end WebRTC P2P integration tests using real `node-datachannel` on localhost:
// - Encrypted `p2p.*` signaling over official relay Control Lane -> `kettu-data` DataChannel ->
//   `Noise_IK` `role: 'data'` handshake -> `AcceptVia = 'p2p'` -> binary `rd/control` + `rd/video`
//   streaming with ZERO official relay video traffic.
// - Single `RTCPeerConnection` dual-channel sharing (`kettu` + `kettu-data`).
// - Fail-Closed on community & main relays (`no-community` per #5944; `no-official` blocks all
//   cloud relays), while working P2P (even high-RTT) is never skipped in favor of official relays.

import dgram from 'node:dgram'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PortChannel } from '@shared/port-channel'
import { PortRequestError } from '@shared/port-rpc'
import {
  REMOTE_DESKTOP_ID,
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
import { STUN_BINDING_REQUEST, STUN_BINDING_RESPONSE, STUN_MAGIC_COOKIE } from '@shared/remote/stun'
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
import { probeStunServers, StunPool } from './stun-probe'
import { memoryPorts } from './testing/memory'

const MAIN = 'https://relay.kettu.sh'
const REGIONAL = 'https://sg.relay.kettu.sh'
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function localPeerSystem(
  delayMs?: () => number,
): Promise<PeerSystem & { peers: RtcPeerConnection[] }> {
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
      if (delayMs) {
        const origCreateDc = pc.createDataChannel.bind(pc)
        pc.createDataChannel = (label, opts) => {
          const dc = origCreateDc(label, opts)
          const origSend = dc.send.bind(dc)
          dc.send = (data: Uint8Array) => {
            const ms = delayMs()
            if (ms > 0) {
              setTimeout(() => {
                if (dc.readyState !== 'open') return
                try {
                  origSend(data)
                } catch {
                  // Ignore late timer sends after DataChannel teardown.
                }
              }, ms)
            } else {
              origSend(data)
            }
          }
          return dc
        }
      }
      peers.push(pc)
      return pc
    },
  }
}

async function setupOfficialRelayP2pEnv(options: {
  hostP2p: boolean
  clientP2p: boolean
  clientP2pGate?: () => boolean
  clientP2pDelayMs?: () => number
  compareAfterMs?: number
  keepalive?: { quietMs: number; answerMs: number }
  regionalGroup?: 'official' | 'community'
}) {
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
  const clientPeers = options.clientP2p ? await localPeerSystem(options.clientP2pDelayMs) : null

  const router = new DataLaneRouter()
  const acceptedViaList: Array<'direct' | 'p2p' | 'relay'> = []
  const fileTransferViaList: AcceptVia[] = []
  router.registerCore('file-transfer', (ctx) => {
    fileTransferViaList.push(ctx.acceptVia ?? 'direct')
    const stream = ctx.accept()
    stream.onData((chunk) => {
      stream.consume(chunk.byteLength)
      void stream.write(chunk).catch(() => {})
    })
    stream.onEnd(() => {
      void stream.end().catch(() => {})
    })
  })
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
      agentEnd.onMessage((raw) => {
        const msg = raw as { type?: string; id?: number; method?: string }
        if (msg?.type === 'request' && typeof msg.id === 'number') {
          agentEnd.send({
            type: 'response',
            id: msg.id,
            result: { ok: true, method: msg.method },
          })
        }
      })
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
    {
      id: 'sg',
      url: REGIONAL,
      rtt: 25,
      bulk: true,
      ...(options.regionalGroup ? { group: options.regionalGroup } : {}),
    },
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
    peers: () => ((options.clientP2pGate?.() ?? true) ? clientPeers : null),
    punched: (opened, reason) => punchEvents.push({ opened, ...(reason ? { reason } : {}) }),
    ...(options.compareAfterMs !== undefined ? { compareAfterMs: options.compareAfterMs } : {}),
    ...(options.keepalive ? { keepalive: options.keepalive } : {}),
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
    server,
    client,
    knownHost,
    acceptedViaList,
    fileTransferViaList,
    punchEvents,
    hostPeers,
    clientPeers,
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
        pluginId: REMOTE_DESKTOP_ID,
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
        pluginId: REMOTE_DESKTOP_ID,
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
        pluginId: REMOTE_DESKTOP_ID,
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

    // Non-Remote-Desktop Data Lanes (e.g. file-transfer) gracefully fall back to the relay!
    const fallbackTransfer = await env.client.openDataStreamWithLane(env.knownHost.id, {
      kind: 'core',
      service: 'file-transfer',
    })
    expect(fallbackTransfer.lane.via).toMatchObject({ relay: REGIONAL })
    await fallbackTransfer.stream.cancel()
  }, 15_000)

  it('automatically upgrades Control Lane off relay to P2P with warm relay Standby and reuses the single PC for file-transfer Data Lane', async () => {
    const env = await setupOfficialRelayP2pEnv({
      hostP2p: true,
      clientP2p: true,
      compareAfterMs: 60,
    })

    // Background Control Lane upgrade migrates off official relay onto WebRTC P2P (`kettu`) while
    // keeping the regional relay warm as Standby!
    await vi.waitFor(
      () => {
        const info = env.client.hostRouteInfo(env.knownHost.id)
        expect(info.online).toBe(true)
        expect(info.routeKind).toBe('p2p')
        expect(info.onOfficialRelay).toBe(false)
      },
      { timeout: 10_000 },
    )

    const status = env.client.list().find((h) => h.id === env.knownHost.id)!
    expect(status.connection).toMatchObject({
      state: 'online',
      peer: true,
      standbyRelay: REGIONAL,
    })
    expect(env.clientPeers!.peers).toHaveLength(1)
    expect(env.hostPeers!.peers).toHaveLength(1)
    expect(env.punchEvents).toEqual([{ opened: true }])

    const mainSocketsBefore = env.relays.relay(MAIN).sockets.length
    const regionalSocketsBefore = env.relays.relay(REGIONAL).sockets.length

    // Open a non-Remote-Desktop Data Lane (`core:file-transfer`) -> reuses the EXACT same
    // established RTCPeerConnection (`kettu-data`) with 0 extra ICE punches and 0 new relay sockets!
    const openedTransfer = await env.client.openDataStreamWithLane(env.knownHost.id, {
      kind: 'core',
      service: 'file-transfer',
    })
    expect(openedTransfer.lane.via).toEqual({ peer: true })
    expect(openedTransfer.lane.routeKind).toBe('p2p')
    expect(openedTransfer.lane.viaOfficialRelay).toBe(false)
    expect(env.fileTransferViaList).toEqual(['p2p'])
    expect(env.clientPeers!.peers).toHaveLength(1)
    expect(env.hostPeers!.peers).toHaveLength(1)
    expect(env.punchEvents).toEqual([{ opened: true }])
    expect(env.relays.relay(MAIN).sockets.length).toBe(mainSocketsBefore)
    expect(env.relays.relay(REGIONAL).sockets.length).toBe(regionalSocketsBefore)

    // Verify binary Data Lane payload echoes intact over P2P `kettu-data`!
    const payload = new TextEncoder().encode('zero-turn-p2p-file-transfer-payload')
    const echoed = new Promise<Uint8Array>((resolve) => {
      const chunks: Uint8Array[] = []
      let total = 0
      openedTransfer.stream.onData((chunk) => {
        openedTransfer.stream.consume(chunk.byteLength)
        chunks.push(chunk.slice())
        total += chunk.byteLength
        if (total >= payload.byteLength) {
          const out = new Uint8Array(total)
          let offset = 0
          for (const c of chunks) {
            out.set(c, offset)
            offset += c.byteLength
          }
          resolve(out)
        }
      })
    })
    await openedTransfer.stream.write(payload)
    await openedTransfer.stream.end()
    expect(new TextDecoder().decode(await echoed)).toBe('zero-turn-p2p-file-transfer-payload')

    // Verify both server sessionReports() and client HostConnection report P2P connected status
    // plus active/cumulative Data Lane traffic and route observability!
    await vi.waitFor(() => {
      const hostConn = env.client.list().find((h) => h.id === env.knownHost.id)!.connection
      expect(hostConn).toMatchObject({
        state: 'online',
        peer: true,
        p2p: { state: 'connected' },
        dataLane: { via: 'p2p', streams: 1 },
      })
      if (hostConn.state === 'online') {
        expect(hostConn.dataBytesIn ?? 0).toBeGreaterThanOrEqual(payload.byteLength)
        expect(hostConn.dataBytesOut ?? 0).toBeGreaterThanOrEqual(payload.byteLength)
        expect(hostConn.bytesIn ?? 0).toBeGreaterThanOrEqual(hostConn.dataBytesIn ?? 0)
        expect(hostConn.bytesOut ?? 0).toBeGreaterThanOrEqual(hostConn.dataBytesOut ?? 0)
      }
      const [serverReport] = env.server.sessionReports()
      expect(serverReport).toMatchObject({
        via: 'p2p',
        p2p: { state: 'connected' },
        dataLane: { via: 'p2p' },
      })
      expect(serverReport!.dataBytesIn ?? 0).toBeGreaterThanOrEqual(payload.byteLength)
      expect(serverReport!.dataBytesOut ?? 0).toBeGreaterThanOrEqual(payload.byteLength)
      expect(serverReport!.bytesIn).toBeGreaterThanOrEqual(serverReport!.dataBytesIn ?? 0)
      expect(serverReport!.bytesOut).toBeGreaterThanOrEqual(serverReport!.dataBytesOut ?? 0)
    })
  }, 20_000)

  it('surfaces P2P failure diagnostics while relayed and upgrades immediately on one-click retryP2p', async () => {
    let allowClientP2p = false
    const env = await setupOfficialRelayP2pEnv({
      hostP2p: true,
      clientP2p: true,
      clientP2pGate: () => allowClientP2p,
      compareAfterMs: 40,
    })

    // Initial background P2P upgrade fails because client WebRTC is gated off -> connection stays on
    // official relay and exposes `p2p: { state: 'failed', reason: 'unsupported' }` for Topology UI!
    await vi.waitFor(() => {
      const conn = env.client.list().find((h) => h.id === env.knownHost.id)!.connection
      expect(conn).toMatchObject({
        state: 'online',
        relay: REGIONAL,
        p2p: { state: 'failed', reason: 'unsupported' },
      })
    })

    // Re-enable client P2P and invoke one-click `retryP2p`: bypasses backoff and upgrades to P2P!
    allowClientP2p = true
    env.client.retryP2p(env.knownHost.id)

    await vi.waitFor(
      () => {
        const conn = env.client.list().find((h) => h.id === env.knownHost.id)!.connection
        expect(conn).toMatchObject({
          state: 'online',
          peer: true,
          standbyRelay: REGIONAL,
          p2p: { state: 'connected' },
        })
      },
      { timeout: 10_000 },
    )
  }, 20_000)

  it('keeps the faster relay when cross-border P2P measures slower, routes bulk Data Lane over relay, and upgrades on retryP2p once fast', async () => {
    let p2pDelay = 200
    const env = await setupOfficialRelayP2pEnv({
      hostP2p: true,
      clientP2p: true,
      clientP2pDelayMs: () => p2pDelay,
      compareAfterMs: 40,
      keepalive: { quietMs: 80, answerMs: 2_000 },
      regionalGroup: 'official',
    })

    // P2P punches cleanly, measures >=200ms vs <30ms on the regional relay, and keeps the faster relay!
    await vi.waitFor(
      () => {
        const conn = env.client.list().find((h) => h.id === env.knownHost.id)!.connection
        expect(conn).toMatchObject({
          state: 'online',
          relay: REGIONAL,
          p2p: { state: 'slower_than_relay' },
        })
        if (conn.state === 'online') {
          expect(conn.p2p?.p2pRtt ?? 0).toBeGreaterThanOrEqual(180)
          expect(conn.p2p?.relayRtt ?? 999).toBeLessThan(60)
        }
      },
      { timeout: 10_000 },
    )

    // File-transfer Data Lane skips slow P2P and takes the faster uncapped bulk regional relay!
    const fastRelayTransfer = await env.client.openDataStreamWithLane(env.knownHost.id, {
      kind: 'core',
      service: 'file-transfer',
    })
    expect(fastRelayTransfer.lane.via).toMatchObject({ relay: REGIONAL })
    await fastRelayTransfer.stream.cancel()

    // Remote Desktop (`rd/control` + `rd/video`) MUST NOT skip working P2P for an official cloud
    // relay even when Control Lane recorded `slower_than_relay` against that official relay!
    const mainSocketsBeforeRd = env.relays.relay(MAIN).sockets.length
    const regionalSocketsBeforeRd = env.relays.relay(REGIONAL).sockets.length
    const rdControl = await env.client.openDataStreamWithLane(
      env.knownHost.id,
      {
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_ID,
        channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
      },
      { viewerId: 'rd_slow_p2p', mode: 'control' },
    )
    expect(rdControl.lane.via).toEqual({ peer: true })
    expect(rdControl.lane.viaOfficialRelay).toBe(false)
    expect(env.relays.relay(MAIN).sockets.length).toBe(mainSocketsBeforeRd)
    expect(env.relays.relay(REGIONAL).sockets.length).toBe(regionalSocketsBeforeRd)
    await rdControl.stream.cancel()

    // Once cross-border congestion clears, one-click retryP2p re-measures and upgrades to P2P!
    p2pDelay = 0
    env.client.retryP2p(env.knownHost.id)
    await vi.waitFor(
      () => {
        const conn = env.client.list().find((h) => h.id === env.knownHost.id)!.connection
        expect(conn).toMatchObject({
          state: 'online',
          peer: true,
          standbyRelay: REGIONAL,
          p2p: { state: 'connected' },
        })
      },
      { timeout: 10_000 },
    )

    // If P2P later degrades and the user selects a manual preferred relay that beats degraded P2P,
    // Control Lane switches to that faster preferred relay and records slower_than_relay!
    p2pDelay = 220
    await new Promise((resolve) => setTimeout(resolve, 350))
    env.client.setRelayPreference(REGIONAL)
    await vi.waitFor(
      () => {
        const conn = env.client.list().find((h) => h.id === env.knownHost.id)!.connection
        expect(conn).toMatchObject({
          state: 'online',
          relay: REGIONAL,
          p2p: { state: 'slower_than_relay' },
        })
      },
      { timeout: 10_000 },
    )
  }, 25_000)
})

async function startLocalUdpStunServer(options: {
  mode: 'echo' | 'drop'
  mappedPort?: number
  delayMs?: number
}): Promise<{ port: number; requests: () => number }> {
  const sock = dgram.createSocket('udp4')
  let count = 0
  sock.on('message', (msg, rinfo) => {
    if (msg.byteLength < 20) return
    const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength)
    if (
      view.getUint16(0, false) !== STUN_BINDING_REQUEST ||
      view.getUint32(4, false) !== STUN_MAGIC_COOKIE
    ) {
      return
    }
    count++
    if (options.mode === 'drop') return

    const reply = Buffer.alloc(32)
    reply.writeUInt16BE(STUN_BINDING_RESPONSE, 0)
    reply.writeUInt16BE(12, 2)
    reply.writeUInt32BE(STUN_MAGIC_COOKIE, 4)
    msg.copy(reply, 8, 8, 20)
    // XOR-MAPPED-ADDRESS (0x0020)
    reply.writeUInt16BE(0x0020, 20)
    reply.writeUInt16BE(8, 22)
    reply[24] = 0
    reply[25] = 0x01
    const extPort = options.mappedPort ?? rinfo.port
    reply.writeUInt16BE(extPort ^ (STUN_MAGIC_COOKIE >>> 16), 26)
    const octets = rinfo.address.split('.').map((n) => Number(n) & 0xff)
    for (let i = 0; i < 4; i++) {
      reply[28 + i] = (octets[i] ?? 127) ^ reply[4 + i]!
    }
    const sendReply = (): void => {
      try {
        sock.send(reply, rinfo.port, rinfo.address)
      } catch {
        // Socket already closed.
      }
    }
    if (options.delayMs && options.delayMs > 0) setTimeout(sendReply, options.delayMs)
    else sendReply()
  })

  await new Promise<void>((resolve, reject) => {
    sock.once('error', reject)
    sock.bind(0, '127.0.0.1', () => resolve())
  })
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        try {
          sock.close(() => resolve())
        } catch {
          resolve()
        }
      }),
  )
  const addr = sock.address()
  return {
    port: typeof addr === 'string' ? 0 : addr.port,
    requests: () => count,
  }
}

describe('Real UDP STUN RTT prober, NAT classifier, and zero-third-party StunPool', () => {
  it('promotes the live STUN server ahead of a silent blackholed STUN server for libjuice', async () => {
    const dead = await startLocalUdpStunServer({ mode: 'drop' })
    const fast = await startLocalUdpStunServer({ mode: 'echo' })
    const slow = await startLocalUdpStunServer({ mode: 'echo', delayMs: 45 })

    const snapshot = await probeStunServers(
      [`127.0.0.1:${dead.port}`, `127.0.0.1:${slow.port}`, `127.0.0.1:${fast.port}`],
      { timeoutMs: 140, retryAfterMs: 60 },
    )

    expect(snapshot.nat).toBe('cone')
    expect(snapshot.ranked[0]).toBe(`stun:127.0.0.1:${fast.port}`)
    expect(snapshot.ranked[1]).toBe(`stun:127.0.0.1:${slow.port}`)
    expect(snapshot.ranked[2]).toBe(`stun:127.0.0.1:${dead.port}`)
    expect(dead.requests()).toBeGreaterThanOrEqual(1)
  })

  it('detects symmetric_nat when two STUN servers observe distinct mapped ports on one UDP socket', async () => {
    const stunA = await startLocalUdpStunServer({ mode: 'echo', mappedPort: 41001 })
    const stunB = await startLocalUdpStunServer({ mode: 'echo', mappedPort: 41002 })

    const snapshot = await probeStunServers(
      [`127.0.0.1:${stunA.port}`, `127.0.0.1:${stunB.port}`],
      { timeoutMs: 250 },
    )
    expect(snapshot.nat).toBe('symmetric_nat')
    expect(snapshot.samples).toHaveLength(2)
  })

  it('classifies udp_blocked when all STUN servers time out over UDP', async () => {
    const deadA = await startLocalUdpStunServer({ mode: 'drop' })
    const deadB = await startLocalUdpStunServer({ mode: 'drop' })

    const snapshot = await probeStunServers(
      [`127.0.0.1:${deadA.port}`, `127.0.0.1:${deadB.port}`],
      { timeoutMs: 100, retryAfterMs: 40 },
    )
    expect(snapshot.nat).toBe('udp_blocked')
    expect(snapshot.samples).toHaveLength(0)
  })

  it('enforces Local Mode privacy in StunPool while resolving own-relay :port STUN shorthands', async () => {
    const ownStun = await startLocalUdpStunServer({ mode: 'echo' })
    const cloudStun = await startLocalUdpStunServer({ mode: 'echo' })
    const create = await loadPeers(log)
    expect(create).not.toBeNull()

    let cloudAllowed = false
    const pool = new StunPool({
      factory: () => create,
      cloudAllowed: () => cloudAllowed,
      ownRelays: () => [{ url: 'https://127.0.0.1:9443' }],
      fetchOwnInfo: async () => ({
        relay: 'kettu',
        protocol: 1,
        stun: [`:${ownStun.port}`],
      }),
      signedStun: () => [`127.0.0.1:${cloudStun.port}`],
      envStun: () => [],
      probeOptions: { timeoutMs: 200 },
    })

    const sys = pool.peerSystem()!
    const preparedLocal = await sys.prepare!()
    // In Local Mode (`cloudAllowed === false`), ONLY own-relay STUN is probed; cloud STUN gets 0 packets!
    expect(preparedLocal.stun).toEqual([`stun:127.0.0.1:${ownStun.port}`])
    expect(ownStun.requests()).toBeGreaterThanOrEqual(1)
    expect(cloudStun.requests()).toBe(0)
    // With a single STUN endpoint, UDP works (not udp_blocked) while cone vs symmetric awaits >=2 servers.
    expect(pool.diagnostics()).toEqual({
      available: true,
      nat: 'unknown',
      stunSources: ['own-relay'],
      stunCount: 1,
    })

    // Turning cloud on includes both own-relay (priority 1) and verified cloud STUN (priority 2).
    cloudAllowed = true
    pool.invalidate()
    await pool.probeNow()
    expect(pool.diagnostics()).toEqual({
      available: true,
      nat: 'cone',
      stunSources: ['own-relay', 'cloud'],
      stunCount: 2,
    })
    const preparedCloud = await sys.prepare!()
    expect(preparedCloud.stun).toContain(`stun:127.0.0.1:${ownStun.port}`)
    expect(preparedCloud.stun).toContain(`stun:127.0.0.1:${cloudStun.port}`)
    expect(preparedCloud.nat).toBe('cone')
    expect(cloudStun.requests()).toBeGreaterThanOrEqual(1)
  })

  it('gathers normalized W3C srflx trickle candidates from the top-ranked live STUN server when primary STUN is dead', async () => {
    const deadStun = await startLocalUdpStunServer({ mode: 'drop' })
    const liveStun = await startLocalUdpStunServer({ mode: 'echo', mappedPort: 49123 })
    const create = await loadPeers(log)
    expect(create).not.toBeNull()

    const pool = new StunPool({
      factory: () => create,
      cloudAllowed: () => true,
      signedStun: () => [`127.0.0.1:${deadStun.port}`, `127.0.0.1:${liveStun.port}`],
      envStun: () => [],
      probeOptions: { timeoutMs: 140, retryAfterMs: 50 },
    })

    const sent: P2pMessage[] = []
    const offer = new PeerOffer({
      system: pool.peerSystem()!,
      label: P2P_LABEL,
      send: (msg) => sent.push(msg),
    })
    cleanups.push(() => offer.close())

    await vi.waitFor(
      () => {
        const cands = sent
          .filter(
            (m): m is Extract<P2pMessage, { type: 'p2p.candidate' }> => m.type === 'p2p.candidate',
          )
          .map((m) => m.candidate)
        expect(
          cands.some((c) => c.startsWith('candidate:') && c.includes(' 49123 typ srflx')),
        ).toBe(true)
        expect(cands.every((c) => !c.startsWith('a='))).toBe(true)
      },
      { timeout: 5_000 },
    )
  })

  it('bounds hung own-relay /v1 warm-up in prepare() and discards stale cloud STUN results when Local Mode flips mid-probe', async () => {
    const cloudStunA = await startLocalUdpStunServer({
      mode: 'echo',
      delayMs: 120,
      mappedPort: 50001,
    })
    const cloudStunB = await startLocalUdpStunServer({
      mode: 'echo',
      delayMs: 120,
      mappedPort: 50002,
    })
    const create = await loadPeers(log)
    expect(create).not.toBeNull()

    // 1) A hung own-relay `/v1` request must NOT block `prepare()` for the entire 15s punch budget.
    const hungPool = new StunPool({
      factory: () => create,
      cloudAllowed: () => true,
      ownRelays: () => [{ url: 'https://192.0.2.99:9443' }],
      fetchOwnInfo: () => new Promise(() => {}),
      signedStun: () => [`127.0.0.1:${cloudStunA.port}`],
      envStun: () => [],
      probeOptions: { timeoutMs: 300 },
    })
    const t0 = Date.now()
    const hungPrepared = await hungPool.peerSystem()!.prepare!()
    const elapsedMs = Date.now() - t0
    expect(elapsedMs).toBeLessThan(3_500)
    expect(hungPrepared.stun).toEqual([`stun:127.0.0.1:${cloudStunA.port}`])

    // 2) Flipping Local Mode (`cloudAllowed = false`) while a cloud STUN UDP probe is in flight
    // must discard both cloud STUN URLs and the cloud-derived NAT classification (CWE-200 guard).
    let allowCloud = true
    const policyPool = new StunPool({
      factory: () => create,
      cloudAllowed: () => allowCloud,
      signedStun: () => [`127.0.0.1:${cloudStunA.port}`, `127.0.0.1:${cloudStunB.port}`],
      envStun: () => [],
      probeOptions: { timeoutMs: 400 },
    })
    const pendingPrepare = policyPool.peerSystem()!.prepare!()
    await new Promise((resolve) => setTimeout(resolve, 30))
    allowCloud = false
    policyPool.invalidate()

    const afterPolicyFlip = await pendingPrepare
    expect(afterPolicyFlip).toEqual({ stun: [] })
    expect(policyPool.diagnostics()).toEqual({
      available: true,
      nat: 'unknown',
      stunSources: [],
      stunCount: 0,
    })

    // 3) Same policy guard on manual `probeNow()`: flipping Local Mode mid-probe must NOT cache
    // cloud-derived `symmetric_nat` into diagnostics().
    allowCloud = true
    const pendingProbeNow = policyPool.probeNow()
    await new Promise((resolve) => setTimeout(resolve, 30))
    allowCloud = false
    policyPool.invalidate()
    const diagAfterFlip = await pendingProbeNow
    expect(diagAfterFlip).toEqual({
      available: true,
      nat: 'unknown',
      stunSources: [],
      stunCount: 0,
    })

    // 4) Bounded DNS resolution in probeStunServers: one stalled lookup must not block live STUN
    // endpoints or exceed the probe timeout budget.
    const tDns = Date.now()
    const dnsBounded = await probeStunServers(
      [`stalled.invalid:${cloudStunA.port}`, `127.0.0.1:${cloudStunA.port}`],
      {
        timeoutMs: 220,
        lookup: (host) =>
          host === 'stalled.invalid'
            ? new Promise(() => {})
            : Promise.resolve([{ address: '127.0.0.1', family: 4 as const }]),
      },
    )
    expect(Date.now() - tDns).toBeLessThan(1_000)
    expect(dnsBounded.ranked[0]).toBe(`stun:127.0.0.1:${cloudStunA.port}`)

    // 5) Late own-relay STUN discovery completing while initial cloud probe is in flight is probed
    // and cached before final selection so the live own-relay STUN ranks ahead of a dead cloud
    // STUN and diagnostics() reflects the measured NAT classification!
    const deadCloud = await startLocalUdpStunServer({ mode: 'drop' })
    const liveOwnA = await startLocalUdpStunServer({ mode: 'echo', mappedPort: 60111 })
    const liveOwnB = await startLocalUdpStunServer({ mode: 'echo', mappedPort: 60111 })
    const lateOwnPool = new StunPool({
      factory: () => create,
      cloudAllowed: () => true,
      ownRelays: () => [{ url: 'https://127.0.0.1:9444' }],
      fetchOwnInfo: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_560))
        return {
          relay: 'kettu',
          protocol: 1,
          stun: [`:${liveOwnA.port}`, `:${liveOwnB.port}`],
        }
      },
      signedStun: () => [`127.0.0.1:${deadCloud.port}`],
      envStun: () => [],
      probeOptions: { timeoutMs: 240, retryAfterMs: 100 },
    })
    const latePrepared = await lateOwnPool.peerSystem()!.prepare!()
    expect([`stun:127.0.0.1:${liveOwnA.port}`, `stun:127.0.0.1:${liveOwnB.port}`]).toContain(
      latePrepared.stun[0],
    )
    expect(latePrepared.nat).toBe('cone')
    expect(lateOwnPool.diagnostics().nat).toBe('cone')
  })
})
