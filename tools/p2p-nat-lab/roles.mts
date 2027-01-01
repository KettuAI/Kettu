// Bundled by `tools/p2p-nat-lab/run.mjs` via Vite into a throwaway folder and executed inside
// isolated Linux network namespaces (`ns-wan`, `ns-host`, `ns-client`) in Docker, Podman, or Linux.

import dgram from 'node:dgram'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import type { PortChannel } from '@shared/port-channel'
import { PortRequestError } from '@shared/port-rpc'
import {
  encodeRemoteDesktopVideoFrame,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_ID,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  RemoteDesktopVideoStreamDecoder,
} from '@shared/remote-desktop'
import { FakeRelays } from '@shared/remote/fake-relay'
import { generateKeyPair } from '@shared/remote/noise'
import type { P2pFailureReason, PeerSystem, RtcPeerConnection } from '@shared/remote/p2p'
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
import { webSocketTransport } from '@shared/remote/websocket-transport'
import type { RemoteDesktopLanePortMessage } from '../../src/main/remote-desktop/host-service'
import { ActivityLog } from '../../src/remote-host/activity'
import { HostClient, type ClientRegions } from '../../src/remote-host/client'
import { DataLaneRouter } from '../../src/remote-host/data-lane'
import { bridgeRemoteDesktopDataLane } from '../../src/remote-host/device-remote-desktop'
import { DeviceStore } from '../../src/remote-host/devices'
import { HostStore } from '../../src/remote-host/hosts'
import { PairingCodes } from '../../src/remote-host/pairing'
import { loadPeers } from '../../src/remote-host/peers'
import { RemoteServer, type AcceptVia } from '../../src/remote-host/server'
import { StunPool } from '../../src/remote-host/stun-probe'
import { memoryPorts } from '../../src/remote-host/testing/memory'

const MAIN_ORIGIN = 'http://relay.kettu.lab:8787'
const REGIONAL_ORIGIN = 'http://sg.relay.kettu.lab:8787'
const STUN_1 = '203.0.113.10:3478'
const STUN_2 = '203.0.113.11:3478'
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const log = (): void => {}

async function serveUnixRpc(
  sockPath: string,
  handler: (cmd: Record<string, unknown>) => Promise<unknown>,
): Promise<net.Server> {
  await rm(sockPath, { force: true })
  await mkdir(path.dirname(sockPath), { recursive: true })
  const srv = net.createServer((conn) => {
    let buf = ''
    conn.setEncoding('utf8')
    conn.on('data', (chunk) => {
      buf += chunk
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (!line) continue
        void (async () => {
          try {
            const req = JSON.parse(line) as { id?: number; method?: string } & Record<
              string,
              unknown
            >
            const result = await handler(req)
            conn.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            conn.write(`${JSON.stringify({ ok: false, error: msg })}\n`)
          }
        })()
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(sockPath, () => resolve())
  })
  return srv
}

function listNonLoopbackIps(): string[] {
  const out: string[] = []
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (!a.internal && a.family === 'IPv4') out.push(`${name}:${a.address}`)
    }
  }
  return out
}

async function startUdpStun(
  bindIp: string,
  port: number,
  state: { drop: boolean; requests: number; observedMappings: string[] },
): Promise<dgram.Socket> {
  const sock = dgram.createSocket('udp4')
  sock.on('message', (msg, rinfo) => {
    if (msg.byteLength < 20) return
    const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength)
    if (
      view.getUint16(0, false) !== STUN_BINDING_REQUEST ||
      view.getUint32(4, false) !== STUN_MAGIC_COOKIE
    ) {
      return
    }
    state.requests++
    const observed = `${rinfo.address}:${rinfo.port}`
    if (!state.observedMappings.includes(observed) && state.observedMappings.length < 32) {
      state.observedMappings.push(observed)
    }
    if (state.drop) return

    const reply = Buffer.alloc(32)
    reply.writeUInt16BE(STUN_BINDING_RESPONSE, 0)
    reply.writeUInt16BE(12, 2)
    reply.writeUInt32BE(STUN_MAGIC_COOKIE, 4)
    msg.copy(reply, 8, 8, 20)
    reply.writeUInt16BE(0x0020, 20)
    reply.writeUInt16BE(8, 22)
    reply[24] = 0
    reply[25] = 0x01
    reply.writeUInt16BE(rinfo.port ^ (STUN_MAGIC_COOKIE >>> 16), 26)
    const octets = rinfo.address.split('.').map((n) => Number(n) & 0xff)
    for (let i = 0; i < 4; i++) {
      reply[28 + i] = (octets[i] ?? 127) ^ reply[4 + i]!
    }
    sock.send(reply, rinfo.port, rinfo.address)
  })
  await new Promise<void>((resolve, reject) => {
    sock.once('error', reject)
    sock.bind(port, bindIp, () => resolve())
  })
  return sock
}

async function runWan(sockPath: string): Promise<void> {
  const relays = new FakeRelays()
  relays.accounts.set('tok-host', 'acc-lab')
  relays.accounts.set('tok-device', 'acc-lab')
  relays.relay(MAIN_ORIGIN).features = [DRAIN_FEATURE]
  relays.relay(REGIONAL_ORIGIN).features = [DRAIN_FEATURE]

  let relayedBinaryBytes = 0
  let relayedBinaryFrames = 0
  let wsConnections = 0

  const startHttpRelay = async (bindIp: string, origin: string): Promise<http.Server> => {
    const fakeServer = relays.relay(origin)
    const httpSrv = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', origin)
      if (url.pathname === '/v1') {
        const body = {
          ...(fakeServer.info() as Record<string, unknown>),
          stun: [STUN_1, STUN_2],
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
        return
      }
      if (url.pathname === '/v1/ping') {
        res.writeHead(204)
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })

    const wss = new WebSocketServer({ server: httpSrv })
    wss.on('connection', (wsClient, req) => {
      wsConnections++
      const fullUrl = `${origin.replace(/^http/, 'ws')}${req.url ?? '/'}`
      const fake = fakeServer.open(fullUrl)
      fake.binaryType = 'arraybuffer'
      const pending: Array<{ data: Buffer | string; isBinary: boolean }> = []
      const flush = (): void => {
        if (fake.readyState !== fake.OPEN) return
        while (pending.length > 0) {
          const item = pending.shift()!
          if (!item.isBinary) {
            fake.send(typeof item.data === 'string' ? item.data : item.data.toString('utf8'))
          } else {
            const buf = typeof item.data === 'string' ? Buffer.from(item.data) : item.data
            relayedBinaryBytes += buf.byteLength
            relayedBinaryFrames++
            fake.send(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
          }
        }
      }
      fake.addEventListener('open', () => flush() as never)
      fake.addEventListener('message', ((ev: { data: string | ArrayBuffer | Uint8Array }) => {
        if (wsClient.readyState !== 1) return
        if (typeof ev.data === 'string') {
          wsClient.send(ev.data)
        } else {
          const bytes = ev.data instanceof Uint8Array ? ev.data : new Uint8Array(ev.data)
          relayedBinaryBytes += bytes.byteLength
          relayedBinaryFrames++
          wsClient.send(Buffer.from(bytes))
        }
      }) as never)
      fake.addEventListener('close', ((ev: { code?: number }) => {
        try {
          wsClient.close(ev.code && ev.code >= 1000 ? ev.code : 1000)
        } catch {
          // Ignore close errors.
        }
      }) as never)

      wsClient.on('message', (raw, isBinary) => {
        const buf = Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.isBuffer(raw)
            ? raw
            : Buffer.from(raw as ArrayBuffer)
        pending.push({ data: isBinary ? buf : buf.toString('utf8'), isBinary })
        flush()
      })
      wsClient.on('close', (code) => {
        try {
          fake.close(code && code >= 1000 ? code : 1000)
        } catch {
          // Ignore close errors.
        }
      })
      wsClient.on('error', () => {
        try {
          fake.close(1006)
        } catch {
          // Ignore close errors.
        }
      })
    })

    await new Promise<void>((resolve, reject) => {
      httpSrv.once('error', reject)
      httpSrv.listen(8787, bindIp, () => resolve())
    })
    return httpSrv
  }

  const stun1State = { drop: false, requests: 0, observedMappings: [] as string[] }
  const stun2State = { drop: false, requests: 0, observedMappings: [] as string[] }

  await Promise.all([
    startHttpRelay('203.0.113.10', MAIN_ORIGIN),
    startHttpRelay('203.0.113.11', REGIONAL_ORIGIN),
    startUdpStun('203.0.113.10', 3478, stun1State),
    startUdpStun('203.0.113.11', 3478, stun2State),
  ])

  await serveUnixRpc(sockPath, async (cmd) => {
    switch (cmd.method) {
      case 'metrics':
        return {
          ips: listNonLoopbackIps(),
          mainHosts: [...relays.relay(MAIN_ORIGIN).hosts.keys()],
          regionalHosts: [...relays.relay(REGIONAL_ORIGIN).hosts.keys()],
          relayedBinaryBytes,
          relayedBinaryFrames,
          wsConnections,
          stun1: { ...stun1State },
          stun2: { ...stun2State },
        }
      case 'setStunDrop':
        if (typeof cmd.stun1 === 'boolean') stun1State.drop = cmd.stun1
        if (typeof cmd.stun2 === 'boolean') stun2State.drop = cmd.stun2
        return { stun1Drop: stun1State.drop, stun2Drop: stun2State.drop }
      case 'resetMetrics':
        relayedBinaryBytes = 0
        relayedBinaryFrames = 0
        stun1State.requests = 0
        stun1State.observedMappings = []
        stun2State.requests = 0
        stun2State.observedMappings = []
        return { ok: true }
      default:
        throw new Error(`Unknown wan method: ${String(cmd.method)}`)
    }
  })
}

async function createTrackedPeerPool(logLabel: string) {
  const factory = await loadPeers((_level, msg) =>
    process.stderr.write(`[${logLabel}] ${String(msg)}\n`),
  )
  if (!factory) throw new Error(`node-datachannel failed to load in ${logLabel}`)
  const localCandidates: string[] = []
  const remoteCandidates: string[] = []
  const pcs: RtcPeerConnection[] = []

  const stunPool = new StunPool({
    factory: () => (config) => {
      const pc = factory(config)
      pcs.push(pc)
      const origAddIce = pc.addIceCandidate.bind(pc)
      pc.addIceCandidate = async (init) => {
        if (init.candidate && remoteCandidates.length < 128) {
          remoteCandidates.push(init.candidate)
        }
        return origAddIce(init)
      }
      const origDesc = Object.getOwnPropertyDescriptor(pc, 'onicecandidate')
      let userOnIce: RtcPeerConnection['onicecandidate'] = null
      Object.defineProperty(pc, 'onicecandidate', {
        configurable: true,
        get: () => userOnIce,
        set: (fn: RtcPeerConnection['onicecandidate']) => {
          userOnIce = fn
          origDesc?.set?.call(
            pc,
            fn
              ? (ev) => {
                  if (ev.candidate?.candidate && localCandidates.length < 128) {
                    localCandidates.push(ev.candidate.candidate)
                  }
                  fn(ev)
                }
              : null,
          )
        },
      })
      return pc
    },
    cloudAllowed: () => true,
    signedStun: () => [STUN_1, STUN_2],
    envStun: () => [],
    probeOptions: { timeoutMs: 450, retryAfterMs: 140 },
  })

  return {
    stunPool,
    localCandidates,
    remoteCandidates,
    pcCount: () => pcs.length,
    resetCandidates: () => {
      localCandidates.length = 0
      remoteCandidates.length = 0
    },
  }
}

async function runHost(sockPath: string): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-nat-host-'))
  const [devices, activity] = await Promise.all([
    DeviceStore.load(dir, log),
    ActivityLog.load(dir, log),
  ])
  const hostKey = await generateKeyPair()
  const relaySeed = await newRelaySeed()
  const relayKey = await importRelayKey(relaySeed)
  const rId = await relayHostId(relayKey.publicKey)

  const peerTracker = await createTrackedPeerPool('host')
  const router = new DataLaneRouter()
  const acceptedDataVias: string[] = []

  router.registerCore('file-transfer', (ctx) => {
    acceptedDataVias.push(`file-transfer:${ctx.acceptVia ?? 'direct'}`)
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
    payload: new Uint8Array(4096).fill(0xa5),
  })
  bridgeRemoteDesktopDataLane(
    router,
    async ({ via, channel }) => {
      acceptedDataVias.push(`rd:${channel}:${via}`)
      const [remoteSide, mainSide] = memoryPorts()
      const typedMain = mainSide as PortChannel<RemoteDesktopLanePortMessage>
      typedMain.send({ type: 'lane.ack', ok: true })
      if (channel === REMOTE_DESKTOP_VIDEO_CHANNEL) {
        queueMicrotask(() => typedMain.send({ type: 'lane.data', data: sampleFrame }))
      }
      return remoteSide as PortChannel<RemoteDesktopLanePortMessage>
    },
    log,
  )

  const directPort = 4567
  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity,
    pairing: new PairingCodes({
      hostKey: hostKey.publicKey,
      addresses: () => [{ host: '10.10.1.2', port: directPort }],
      send: () => {},
    }),
    host: { name: 'NAT-A Studio Host', platform: 'linux', version: '1.0.0-lab' },
    uploads: path.join(dir, 'uploads'),
    openAgentPort: async () => {
      const [remoteEnd, agentEnd] = memoryPorts()
      agentEnd.onMessage((raw) => {
        const msg = raw as { type?: string; id?: number; method?: string }
        if (msg?.type === 'request' && typeof msg.id === 'number') {
          agentEnd.send({ type: 'response', id: msg.id, result: { ok: true, method: msg.method } })
        }
      })
      return remoteEnd
    },
    dataLaneRouter: router,
    peers: () => peerTracker.stunPool.peerSystem(),
    changed: () => {},
    log,
  })

  const mainOrigin = relayOrigin(MAIN_ORIGIN)
  const relayHost = new RelayHost({
    id: rId,
    key: relayKey,
    main: MAIN_ORIGIN,
    openSocket: (url) => new WebSocket(url),
    fetchInfo: async (url) => (await fetch(url)).json(),
    accepted: (socket, origin) => {
      const via: AcceptVia =
        mainOrigin !== null && relayOrigin(origin) === mainOrigin ? 'main-relay' : 'official-relay'
      void webSocketTransport(socket, true).then((transport) =>
        server.accept(transport, via, origin),
      )
    },
    changed: () => {},
    log,
  })
  relayHost.setToken('tok-host')
  relayHost.setPlan([
    { id: 'main', url: MAIN_ORIGIN },
    { id: 'sg', url: REGIONAL_ORIGIN, bulk: true },
  ])
  relayHost.start()

  await serveUnixRpc(sockPath, async (cmd) => {
    switch (cmd.method) {
      case 'pairDevice':
        await devices.add({
          publicKey: String(cmd.devicePublicKey),
          name: 'Client In Private LAN B',
          kind: 'desktop',
          platform: 'linux',
          model: 'Linux Netns',
        })
        return { ok: true }
      case 'credentials':
        return {
          ips: listNonLoopbackIps(),
          directPort,
          relayId: rId,
          hostPublicKey: base64(hostKey.publicKey),
        }
      case 'status':
        return {
          ips: listNonLoopbackIps(),
          sessions: server.sessionReports(),
          p2pDiag: peerTracker.stunPool.diagnostics(),
          pcCount: peerTracker.pcCount(),
          localCandidates: peerTracker.localCandidates,
          remoteCandidates: peerTracker.remoteCandidates,
          acceptedDataVias,
        }
      case 'probeStun': {
        const diag = await peerTracker.stunPool.probeNow()
        return {
          diag,
          ranked: peerTracker.stunPool.prober.peekRanked(peerTracker.stunPool.candidates()),
        }
      }
      case 'resetTracking':
        peerTracker.stunPool.invalidate()
        peerTracker.resetCandidates()
        acceptedDataVias.length = 0
        return { ok: true }
      default:
        throw new Error(`Unknown host method: ${String(cmd.method)}`)
    }
  })
}

async function runClient(sockPath: string): Promise<void> {
  const deviceKey = await generateKeyPair()
  const peerTracker = await createTrackedPeerPool('client')
  let activeClient: {
    client: HostClient
    hostId: string
    dir: string
    punchEvents: Array<{ opened: boolean; reason?: P2pFailureReason }>
  } | null = null

  const stopActive = async (): Promise<void> => {
    if (!activeClient) return
    const cur = activeClient
    activeClient = null
    await cur.client.stop()
    await rm(cur.dir, { recursive: true, force: true })
  }

  await serveUnixRpc(sockPath, async (cmd) => {
    switch (cmd.method) {
      case 'publicKey':
        return { devicePublicKey: base64(deviceKey.publicKey), ips: listNonLoopbackIps() }
      case 'probeStun': {
        const diag = await peerTracker.stunPool.probeNow()
        return {
          ips: listNonLoopbackIps(),
          diag,
          ranked: peerTracker.stunPool.prober.peekRanked(peerTracker.stunPool.candidates()),
        }
      }
      case 'connect': {
        await stopActive()
        peerTracker.stunPool.invalidate()
        peerTracker.resetCandidates()

        const creds = cmd.credentials as {
          relayId: string
          hostPublicKey: string
          directPort: number
        }
        const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-nat-client-'))
        const hosts = await HostStore.load(dir, log)
        const rankedList: RankedRegion[] = [
          { id: 'sg', url: REGIONAL_ORIGIN, rtt: 20, bulk: true, group: 'community' },
          { id: 'main', url: MAIN_ORIGIN, rtt: 60 },
        ]
        const regions: ClientRegions = {
          hostRegions: async () => {},
          ranked: () => rankedList,
          rankedForData: () => ({ regions: rankedList, fallbackRateLimited: false }),
          regionBulk: (url) => url === REGIONAL_ORIGIN,
          preferMessage: () => null,
          dialed: () => {},
          drained: () => {},
          allowed: (urls) => urls,
        }

        const known = (await hosts.add({
          publicKey: creds.hostPublicKey,
          name: 'NAT-A Studio Host',
          platform: 'linux',
          version: '1.0.0-lab',
          addresses: cmd.includePrivateAddr ? [{ host: '10.10.1.2', port: creds.directPort }] : [],
          relay: { id: creds.relayId, urls: [MAIN_ORIGIN] },
          deviceName: 'Client In Private LAN B',
        }))!

        const punchEvents: Array<{ opened: boolean; reason?: P2pFailureReason }> = []
        const client = new HostClient({
          key: deviceKey,
          hosts,
          client: { kind: 'desktop', version: '1.0.0-lab', platform: 'linux' },
          name: () => 'Client In Private LAN B',
          changed: () => {},
          pairing: () => {},
          log,
          networkCheckMs: null,
          compareAfterMs: typeof cmd.compareAfterMs === 'number' ? cmd.compareAfterMs : 60,
          relay: {
            main: MAIN_ORIGIN,
            token: () => 'tok-device',
            openSocket: (url) => new WebSocket(url),
            regions,
          },
          peers: (): PeerSystem | null => peerTracker.stunPool.peerSystem(),
          punched: (opened, reason) => punchEvents.push({ opened, ...(reason ? { reason } : {}) }),
        })
        client.start()
        activeClient = { client, hostId: known.id, dir, punchEvents }
        return { hostId: known.id, ipsCount: listNonLoopbackIps().length }
      }
      case 'disconnect':
        await stopActive()
        return { ok: true }
      case 'status': {
        if (!activeClient) {
          return {
            connected: false,
            ipsCount: listNonLoopbackIps().length,
            p2pDiag: peerTracker.stunPool.diagnostics(),
          }
        }
        const hostEntry = activeClient.client.list().find((h) => h.id === activeClient!.hostId)
        return {
          connected: true,
          ipsCount: listNonLoopbackIps().length,
          routeInfo: activeClient.client.hostRouteInfo(activeClient.hostId),
          connection: hostEntry?.connection ?? null,
          p2pDiag: peerTracker.stunPool.diagnostics(),
          punchEvents: activeClient.punchEvents,
          pcCount: peerTracker.pcCount(),
          localCandidates: peerTracker.localCandidates,
          remoteCandidates: peerTracker.remoteCandidates,
        }
      }
      case 'retryP2p':
        if (!activeClient) throw new Error('No active client')
        await peerTracker.stunPool.probeNow()
        activeClient.client.retryP2p(activeClient.hostId)
        return { ok: true }
      case 'fileTransfer': {
        if (!activeClient) throw new Error('No active client')
        const sizeBytes = typeof cmd.sizeBytes === 'number' ? cmd.sizeBytes : 32_768
        const t0 = performance.now()
        const opened = await activeClient.client.openDataStreamWithLane(activeClient.hostId, {
          kind: 'core',
          service: 'file-transfer',
        })
        const payload = new Uint8Array(sizeBytes)
        for (let i = 0; i < sizeBytes; i++) payload[i] = (i * 31 + 7) & 0xff
        const echoedPromise = new Promise<Uint8Array>((resolve, reject) => {
          const chunks: Uint8Array[] = []
          let total = 0
          const timer = setTimeout(() => reject(new Error('file-transfer echo timeout')), 10_000)
          opened.stream.onData((chunk) => {
            opened.stream.consume(chunk.byteLength)
            chunks.push(chunk.slice())
            total += chunk.byteLength
            if (total >= sizeBytes) {
              clearTimeout(timer)
              const merged = new Uint8Array(total)
              let off = 0
              for (const c of chunks) {
                merged.set(c, off)
                off += c.byteLength
              }
              resolve(merged)
            }
          })
        })
        await opened.stream.write(payload)
        await opened.stream.end()
        const echoed = await echoedPromise
        let intact = echoed.byteLength === payload.byteLength
        for (let i = 0; intact && i < payload.byteLength; i++) {
          if (echoed[i] !== payload[i]) intact = false
        }
        return {
          intact,
          bytes: echoed.byteLength,
          elapsedMs: Math.round(performance.now() - t0),
          routeKind: opened.lane.routeKind,
          via: opened.lane.via,
          viaOfficialRelay: opened.lane.viaOfficialRelay,
        }
      }
      case 'remoteDesktop': {
        if (!activeClient) throw new Error('No active client')
        try {
          const ctrl = await activeClient.client.openDataStreamWithLane(
            activeClient.hostId,
            {
              kind: 'plugin',
              pluginId: REMOTE_DESKTOP_ID,
              channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
            },
            { viewerId: 'lab-rd', mode: 'control' },
          )
          const video = await ctrl.lane.openStream(
            {
              kind: 'plugin',
              pluginId: REMOTE_DESKTOP_ID,
              channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
            },
            { viewerId: 'lab-rd' },
          )
          const decoder = new RemoteDesktopVideoStreamDecoder()
          const decoded = await new Promise<{ width: number; height: number; bytes: number }>(
            (resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('rd video frame timeout')), 8_000)
              video.onData((chunk) => {
                video.consume(chunk.byteLength)
                const res = decoder.push(chunk)
                if (res.ok && res.packets.length > 0) {
                  clearTimeout(timer)
                  const p = res.packets[0]!
                  resolve({ width: p.width, height: p.height, bytes: p.payload.byteLength })
                }
              })
            },
          )
          await video.cancel()
          await ctrl.stream.cancel()
          return {
            ok: true,
            routeKind: ctrl.lane.routeKind,
            viaOfficialRelay: ctrl.lane.viaOfficialRelay,
            frame: decoded,
          }
        } catch (err) {
          if (
            err instanceof PortRequestError &&
            err.code === 'restricted' &&
            (err.data as { officialRelayRestricted?: unknown } | undefined)
              ?.officialRelayRestricted === true
          ) {
            return {
              ok: false,
              failedClosed: true,
              code: err.code,
              data: err.data,
            }
          }
          throw err
        }
      }
      default:
        throw new Error(`Unknown client method: ${String(cmd.method)}`)
    }
  })
}

const role = process.argv[2]
const sock = process.argv[3]
if (!role || !sock) {
  process.stderr.write('Usage: node lab-bundle.mjs <wan|host|client> <unix-socket-path>\n')
  process.exit(2)
}
if (role === 'wan') await runWan(sock)
else if (role === 'host') await runHost(sock)
else if (role === 'client') await runClient(sock)
else throw new Error(`Unknown role: ${role}`)
