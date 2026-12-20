// Tests enforcing that the official primary fallback relay (`main-relay`) carries only
// baseline session control, discovery, and config sync (`core:sync`), never continuous video
// streaming (Remote Desktop RPC/Data Lane or live mobile device screen streaming).

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REMOTE_DESKTOP_PLUGIN_ID } from '@shared/native-plugins'
import type { PortChannel } from '@shared/port-channel'
import { PortRequestError } from '@shared/port-rpc'
import {
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
} from '@shared/remote-desktop'
import { startDeviceChannel } from '@shared/remote/device-channel'
import { FakeRelays } from '@shared/remote/fake-relay'
import { generateKeyPair } from '@shared/remote/noise'
import { PROTOCOL_VERSION, type Welcome } from '@shared/remote/protocol'
import {
  DRAIN_FEATURE,
  importRelayKey,
  newRelaySeed,
  relayHostId,
  relayOrigin,
} from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import type { RankedRegion } from '@shared/remote/relay-regions'
import type { MuxStream } from '@shared/remote/stream-mux'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import type { RemoteDesktopLanePortMessage } from '../main/remote-desktop/host-service'
import { ActivityLog } from './activity'
import {
  HostClient,
  dataLaneRelayPolicy,
  disallowsMainOfficialRelay,
  type ClientRegions,
} from './client'
import { ClientDataLane, DataLaneRouter } from './data-lane'
import { DeviceDevices } from './device-devices'
import { DeviceRemoteDesktop, bridgeRemoteDesktopDataLane } from './device-remote-desktop'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer, type AcceptVia } from './server'
import { connectDevice, type TestDevice } from './testing/device'
import { memoryPorts, memoryTransports } from './testing/memory'

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

function rpcCall(device: TestDevice, method: string, params: unknown): Promise<unknown> {
  return (device.port.request as (m: string, p: unknown) => Promise<unknown>)(method, params)
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of chunks) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

async function readStreamAll(stream: MuxStream): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  return new Promise<Uint8Array>((resolve, reject) => {
    let ended = false
    stream.onData((chunk) => {
      chunks.push(chunk.slice())
      stream.consume(chunk.length)
    })
    stream.onEnd(() => {
      ended = true
      resolve(concatBytes(chunks))
    })
    stream.onClose((error) => {
      if (!ended) reject(error ?? new Error('Stream closed before EOF'))
    })
  })
}

async function openRawDataLane(
  server: RemoteServer,
  hostKey: Uint8Array,
  deviceKey: Awaited<ReturnType<typeof generateKeyPair>>,
  via: AcceptVia,
): Promise<ClientDataLane> {
  const [deviceSide, hostSide] = memoryTransports()
  server.accept(hostSide, via)
  const { opened } = await startDeviceChannel({
    transport: deviceSide,
    hostKey,
    key: deviceKey,
    hello: {
      type: 'hello',
      protocol: { min: 1, max: PROTOCOL_VERSION },
      client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
      role: 'data',
    },
  })
  const channel = await opened
  const welcome = await new Promise<Welcome>((resolve) => {
    channel.onMessage((msg) => {
      if (
        typeof msg === 'object' &&
        msg !== null &&
        (msg as { type?: unknown }).type === 'welcome'
      ) {
        resolve(msg as Welcome)
      }
    })
  })
  const lane = new ClientDataLane({
    hostId: 'host-1',
    channel,
    via:
      via === 'direct' || via === 'lan-direct' || via === 'ssh'
        ? { address: { host: '127.0.0.1', port: 47821 } }
        : via === 'p2p'
          ? { peer: true }
          : via === 'own-relay'
            ? { relay: 'https://own.example.test', own: true }
            : { relay: 'https://relay.kettu.sh' },
    viaOfficialRelay: via === 'official-relay' || via === 'community-relay' || via === 'main-relay',
    viaCommunityRelay: via === 'community-relay',
    viaMainRelay: via === 'main-relay',
    welcome,
    rateLimited: false,
    rateLimiter: null,
    log: () => {},
    onEnded: () => {},
  })
  cleanups.push(async () => {
    lane.close()
  })
  return lane
}

async function setupServer() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-main-relay-video-'))
  const logs: string[] = []
  const log = (level: string, message: string) => logs.push(`${level}: ${message}`)
  const [devices, activity] = await Promise.all([
    DeviceStore.load(dir, log),
    ActivityLog.load(dir, log),
  ])
  const hostKey = await generateKeyPair()
  const deviceKey = await generateKeyPair()
  await devices.add({
    publicKey: base64(deviceKey.publicKey),
    name: 'Laptop',
    kind: 'desktop',
    platform: 'macOS',
    model: 'MacBook Pro',
  })

  const router = new DataLaneRouter()
  router.registerCore('sync', (req) => {
    const stream = req.accept()
    stream.onData((chunk) => {
      stream.consume(chunk.byteLength)
      void stream.write(chunk)
    })
    stream.onEnd(() => {
      void stream.end()
    })
  })

  const rdLaneOpens: Array<{ via: 'direct' | 'p2p' | 'relay'; channel: string }> = []
  const offRdLane = bridgeRemoteDesktopDataLane(
    router,
    async ({ via, channel }) => {
      rdLaneOpens.push({ via, channel })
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

  const rdPortEnds: Array<{ port: PortChannel; closed: boolean; methods: string[] }> = []
  const devicePortEnds: Array<{ port: PortChannel; closed: boolean; methods: string[] }> = []

  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity,
    pairing: new PairingCodes({
      hostKey: hostKey.publicKey,
      addresses: () => [],
      send: () => {},
    }),
    host: { name: 'BuildBox', platform: process.platform, version: '1.0.0-test' },
    uploads: path.join(dir, 'uploads'),
    dataLaneRouter: router,
    openAgentPort: async () => {
      const [remoteEnd, agentEnd] = memoryPorts()
      agentEnd.onMessage((raw) => {
        const req = raw as { type?: string; id?: number; method?: string }
        if (req.type === 'request' && typeof req.id === 'number') {
          agentEnd.send({ type: 'response', id: req.id, result: { ok: true, method: req.method } })
        }
      })
      return remoteEnd
    },
    openRemoteDesktopPort: async () => {
      const [remoteEnd, hostEnd] = memoryPorts()
      const record = { port: hostEnd, closed: false, methods: [] as string[] }
      rdPortEnds.push(record)
      hostEnd.onClose(() => {
        record.closed = true
      })
      hostEnd.onMessage((raw) => {
        const req = raw as { type?: string; id?: number; method?: string }
        if (
          req.type === 'request' &&
          typeof req.id === 'number' &&
          typeof req.method === 'string'
        ) {
          record.methods.push(req.method)
          hostEnd.send({
            type: 'response',
            id: req.id,
            result:
              req.method === 'remoteDesktop.status'
                ? { supported: true, installed: true, enabled: true, viewerCount: 0 }
                : { viewerId: 'v1', mode: 'control' },
          })
        }
      })
      return remoteEnd
    },
    openDevicePort: async () => {
      const [remoteEnd, hostEnd] = memoryPorts()
      const record = { port: hostEnd, closed: false, methods: [] as string[] }
      devicePortEnds.push(record)
      hostEnd.onClose(() => {
        record.closed = true
      })
      hostEnd.onMessage((raw) => {
        const req = raw as { type?: string; id?: number; method?: string }
        if (
          req.type === 'request' &&
          typeof req.id === 'number' &&
          typeof req.method === 'string'
        ) {
          record.methods.push(req.method)
          hostEnd.send({
            type: 'response',
            id: req.id,
            result:
              req.method === 'devices.list'
                ? []
                : { screen: { width: 390, height: 844, orientation: 'portrait', codec: 'avc1' } },
          })
        }
      })
      return remoteEnd
    },
    changed: () => {},
    log,
  })

  cleanups.push(async () => {
    offRdLane()
    await server.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })

  const connect = async (
    via: AcceptVia,
    hello?: Parameters<typeof connectDevice>[0]['hello'],
    extra?: Partial<Parameters<typeof connectDevice>[0]>,
  ) => {
    const [deviceSide, hostSide] = memoryTransports()
    server.accept(hostSide, via)
    const dev = await connectDevice({
      transport: deviceSide,
      hostKey: hostKey.publicKey,
      key: deviceKey,
      hello: {
        protocol: { min: 1, max: PROTOCOL_VERSION },
        ...hello,
      },
      acks: true,
      ...extra,
    })
    cleanups.push(async () => dev.close())
    return dev
  }

  return {
    server,
    hostKey,
    deviceKey,
    connect,
    rdPortEnds,
    devicePortEnds,
    rdLaneOpens,
  }
}

describe('Primary fallback relay video streaming restriction (#5736)', () => {
  it('blocks remoteDesktop.open, RD Data Lanes, and devices.watch over main-relay while preserving session control, status, devices.list, and core:sync', async () => {
    const env = await setupServer()
    const device = await env.connect('main-relay')
    await device.first

    // Session control, remoteDesktop.status, and devices.list stay allowed over main-relay.
    await expect(rpcCall(device, 'sessions.list', {})).resolves.toEqual({
      ok: true,
      method: 'sessions.list',
    })
    await expect(rpcCall(device, 'remoteDesktop.status', {})).resolves.toMatchObject({
      supported: true,
      installed: true,
      enabled: true,
    })
    await expect(rpcCall(device, 'devices.list', {})).resolves.toEqual([])

    // Video streaming RPCs are immediately rejected with `restricted` and never forwarded.
    await expect(rpcCall(device, 'remoteDesktop.open', { mode: 'control' })).rejects.toMatchObject({
      code: 'restricted',
    })
    await expect(
      rpcCall(device, 'devices.watch', { deviceId: 'ios-sim:1', sessionId: 's1' }),
    ).rejects.toMatchObject({
      code: 'restricted',
    })
    expect(env.rdPortEnds[0]?.methods).toEqual(['remoteDesktop.status'])
    expect(env.devicePortEnds[0]?.methods).toEqual(['devices.list'])

    // Data Lane over main-relay allows `core:sync` while rejecting `rd/video` and `rd/control`.
    const lane = await openRawDataLane(
      env.server,
      env.hostKey.publicKey,
      env.deviceKey,
      'main-relay',
    )
    const syncStream = await lane.openStream({ kind: 'core', service: 'sync' })
    const payload = new TextEncoder().encode('e2ee-sync-blob')
    const syncRead = readStreamAll(syncStream)
    await syncStream.write(payload)
    await syncStream.end()
    expect(new TextDecoder().decode(await syncRead)).toBe('e2ee-sync-blob')

    await expect(
      lane.openStream({
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
      }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await expect(
      lane.openStream({
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
      }),
    ).rejects.toMatchObject({ code: 'restricted' })
    expect(env.rdLaneOpens).toHaveLength(0)
  })

  it('blocks remoteDesktop.open and RD Data Lanes on community-relay while keeping remoteDesktop.status and devices.watch allowed', async () => {
    const env = await setupServer()
    const device = await env.connect('community-relay')
    await device.first

    // Session control, remoteDesktop.status, and devices.watch stay allowed over community-relay.
    await expect(rpcCall(device, 'sessions.list', {})).resolves.toEqual({
      ok: true,
      method: 'sessions.list',
    })
    await expect(rpcCall(device, 'remoteDesktop.status', {})).resolves.toMatchObject({
      supported: true,
      installed: true,
      enabled: true,
    })
    await expect(
      rpcCall(device, 'devices.watch', { deviceId: 'ios-sim:1', sessionId: 's1' }),
    ).resolves.toMatchObject({ screen: { width: 390, height: 844 } })

    // Remote Desktop open is blocked over free community-relay and main-relay.
    await expect(rpcCall(device, 'remoteDesktop.open', { mode: 'control' })).rejects.toMatchObject({
      code: 'restricted',
    })
    expect(env.rdPortEnds[0]?.methods).toEqual(['remoteDesktop.status'])

    // Data Lane over community-relay allows `core:sync` while rejecting `rd/video` and `rd/control`.
    const lane = await openRawDataLane(
      env.server,
      env.hostKey.publicKey,
      env.deviceKey,
      'community-relay',
    )
    const syncStream = await lane.openStream({ kind: 'core', service: 'sync' })
    const syncRead = readStreamAll(syncStream)
    await syncStream.write(new TextEncoder().encode('community-sync'))
    await syncStream.end()
    expect(new TextDecoder().decode(await syncRead)).toBe('community-sync')

    await expect(
      lane.openStream({
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
      }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await expect(
      lane.openStream({
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
      }),
    ).rejects.toMatchObject({ code: 'restricted' })
    expect(env.rdLaneOpens).toHaveLength(0)
  })

  it('allows remoteDesktop.open, devices.watch, and RD Data Lanes over all 6 allowed paths (lan-direct, direct, ssh, p2p, own-relay, official-relay)', async () => {
    for (const via of [
      'lan-direct',
      'direct',
      'ssh',
      'p2p',
      'own-relay',
      'official-relay',
    ] as const) {
      const env = await setupServer()
      const device = await env.connect(via)
      await device.first

      await expect(
        rpcCall(device, 'remoteDesktop.open', { mode: 'control' }),
      ).resolves.toMatchObject({ viewerId: 'v1' })
      await expect(
        rpcCall(device, 'devices.watch', { deviceId: 'ios-sim:1', sessionId: 's1' }),
      ).resolves.toMatchObject({ screen: { width: 390, height: 844 } })

      const lane = await openRawDataLane(env.server, env.hostKey.publicKey, env.deviceKey, via)
      const videoStream = await lane.openStream({
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
      })
      const videoRead = readStreamAll(videoStream)
      await videoStream.write(Uint8Array.of(1, 2, 3, 4))
      await videoStream.end()
      expect(Array.from(await videoRead)).toEqual([1, 2, 3, 4])

      const controlStream = await lane.openStream({
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
      })
      await controlStream.end()
      expect(env.rdLaneOpens).toHaveLength(2)
      if (via === 'p2p') {
        expect(env.rdLaneOpens.every((entry) => entry.via === 'p2p')).toBe(true)
      } else if (via === 'official-relay' || via === 'own-relay') {
        expect(env.rdLaneOpens.every((entry) => entry.via === 'relay')).toBe(true)
      } else {
        expect(env.rdLaneOpens.every((entry) => entry.via === 'direct')).toBe(true)
      }
    }
  })

  it('immediately closes active Remote Desktop port (while keeping devices.watch open) when session.resume moves onto community-relay', async () => {
    const env = await setupServer()
    const directDevice = await env.connect('direct')
    const welcome = (await directDevice.first) as Welcome

    await expect(
      rpcCall(directDevice, 'remoteDesktop.open', { mode: 'control' }),
    ).resolves.toMatchObject({ viewerId: 'v1' })
    await expect(
      rpcCall(directDevice, 'devices.watch', { deviceId: 'ios-sim:1', sessionId: 's1' }),
    ).resolves.toMatchObject({ screen: { width: 390, height: 844 } })

    const activeRdPort = env.rdPortEnds[0]!
    const activeDevPort = env.devicePortEnds[0]!
    await directDevice.ack()
    const receivedBeforeSwitch = directDevice.received()

    // Dynamically resume onto `community-relay`: Remote Desktop closes, devices stays open.
    const resumedDevice = await env.connect(
      'community-relay',
      { resume: { token: welcome.resume!, received: receivedBeforeSwitch } },
      { received: receivedBeforeSwitch },
    )
    const resumedWelcome = (await resumedDevice.first) as Welcome
    expect(resumedWelcome.resumed).toBeDefined()

    await vi.waitFor(() => {
      expect(activeRdPort.closed).toBe(true)
    })
    expect(activeDevPort.closed).toBe(false)

    await expect(
      rpcCall(resumedDevice, 'remoteDesktop.open', { mode: 'control' }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await expect(rpcCall(resumedDevice, 'remoteDesktop.status', {})).resolves.toMatchObject({
      supported: true,
    })
  })

  it('immediately closes active Remote Desktop and Device ports when session.resume falls back to main-relay', async () => {
    const env = await setupServer()
    const directDevice = await env.connect('direct')
    const welcome = (await directDevice.first) as Welcome
    expect(welcome.resume).toBeTypeOf('string')

    await expect(
      rpcCall(directDevice, 'remoteDesktop.open', { mode: 'control' }),
    ).resolves.toMatchObject({ viewerId: 'v1' })
    await expect(
      rpcCall(directDevice, 'devices.watch', { deviceId: 'ios-sim:1', sessionId: 's1' }),
    ).resolves.toMatchObject({ screen: { width: 390, height: 844 } })

    const activeRdPort = env.rdPortEnds[0]!
    const activeDevPort = env.devicePortEnds[0]!
    expect(activeRdPort.closed).toBe(false)
    expect(activeDevPort.closed).toBe(false)

    // Frames are delivered while on direct path.
    activeRdPort.port.send({
      type: 'event',
      event: { type: 'remoteDesktop.frame', viewerId: 'v1', seq: 1, data: Uint8Array.of(9, 8) },
    })
    activeDevPort.port.send({
      type: 'event',
      event: {
        type: 'device.frame',
        deviceId: 'ios-sim:1',
        seq: 1,
        kind: 'key',
        data: Uint8Array.of(7, 6),
      },
    })
    await vi.waitFor(() => {
      const types = directDevice.port.events.map((e) => (e as { type?: string }).type)
      expect(types).toContain('remoteDesktop.frame')
      expect(types).toContain('device.frame')
    })
    await directDevice.ack()
    const receivedBeforeSwitch = directDevice.received()

    // Dynamically resume the same session over `main-relay`.
    const resumedDevice = await env.connect(
      'main-relay',
      { resume: { token: welcome.resume!, received: receivedBeforeSwitch } },
      { received: receivedBeforeSwitch },
    )
    const resumedWelcome = (await resumedDevice.first) as Welcome
    expect(resumedWelcome.resumed).toBeDefined()

    // Both underlying host ports must close immediately so capture stops.
    await vi.waitFor(() => {
      expect(activeRdPort.closed).toBe(true)
      expect(activeDevPort.closed).toBe(true)
    })

    // Zero video frames may be emitted on the resumed main-relay connection.
    const leakedFrames = resumedDevice.port.events.filter((e) => {
      const type = (e as { type?: string }).type
      return type === 'remoteDesktop.frame' || type === 'device.frame'
    })
    expect(leakedFrames).toHaveLength(0)

    // Subsequent open/watch calls are refused with `restricted`, while status/list still work.
    await expect(
      rpcCall(resumedDevice, 'remoteDesktop.open', { mode: 'control' }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await expect(
      rpcCall(resumedDevice, 'devices.watch', { deviceId: 'ios-sim:1', sessionId: 's1' }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await expect(rpcCall(resumedDevice, 'remoteDesktop.status', {})).resolves.toMatchObject({
      supported: true,
    })
    await expect(rpcCall(resumedDevice, 'devices.list', {})).resolves.toEqual([])
  })

  it('drops outbound remoteDesktop.frame and device.frame events as a safety net when viaMainRelay is true', async () => {
    let onMainRelay = false
    const rdSent: unknown[] = []
    const [rdRemoteEnd, rdHostEnd] = memoryPorts()
    const rd = new DeviceRemoteDesktop({
      device: { id: 'dev-1', name: 'Laptop' },
      via: () => 'relay',
      viaMainRelay: () => onMainRelay,
      open: async () => rdRemoteEnd,
      send: (v) => rdSent.push(v),
      log: () => {},
    })
    rd.request({ type: 'request', id: 1, method: 'remoteDesktop.status', params: {} })
    await vi.waitFor(() => expect(rdHostEnd).toBeDefined())
    onMainRelay = true
    rdHostEnd.send({
      type: 'event',
      event: { type: 'remoteDesktop.frame', viewerId: 'v1', seq: 2, data: Uint8Array.of(1, 2) },
    })
    rdHostEnd.send({
      type: 'event',
      event: { type: 'remoteDesktop.status', status: { enabled: true } },
    })
    await vi.waitFor(() => {
      expect(
        rdSent.some(
          (m) => (m as { event?: { type?: string } }).event?.type === 'remoteDesktop.status',
        ),
      ).toBe(true)
    })
    expect(
      rdSent.some(
        (m) => (m as { event?: { type?: string } }).event?.type === 'remoteDesktop.frame',
      ),
    ).toBe(false)
    rd.close(null)

    onMainRelay = false
    const devSent: unknown[] = []
    const [devRemoteEnd, devHostEnd] = memoryPorts()
    const dev = new DeviceDevices({
      device: { id: 'dev-1', name: 'Laptop' },
      viaMainRelay: () => onMainRelay,
      open: async () => devRemoteEnd,
      send: (v) => devSent.push(v),
      log: () => {},
    })
    dev.request({ type: 'request', id: 1, method: 'devices.list', params: {} })
    await vi.waitFor(() => expect(devHostEnd).toBeDefined())
    onMainRelay = true
    devHostEnd.send({
      type: 'event',
      event: {
        type: 'device.frame',
        deviceId: 'ios-sim:1',
        seq: 2,
        kind: 'key',
        data: Uint8Array.of(3, 4),
      },
    })
    devHostEnd.send({
      type: 'event',
      event: { type: 'devices.changed', devices: [] },
    })
    await vi.waitFor(() => {
      expect(
        devSent.some((m) => (m as { event?: { type?: string } }).event?.type === 'devices.changed'),
      ).toBe(true)
    })
    expect(
      devSent.some((m) => (m as { event?: { type?: string } }).event?.type === 'device.frame'),
    ).toBe(false)
    dev.close(null)
  })
})

describe('HostClient Data Lane main-relay exclusion (#5736)', () => {
  const MAIN = 'https://relay.kettu.sh'
  const REGIONAL = 'https://sg.relay.kettu.sh'
  const OWN = 'https://own.example.test'

  async function setupRelayClient(options: {
    hasRegional?: boolean
    regionalGroup?: 'official' | 'community'
    regionalOnline?: boolean
    hasOwn?: boolean
    rankedIncludesRegional?: boolean
    controlLane?: boolean
  }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-client-main-relay-'))
    const log = () => {}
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
      name: 'Client',
      kind: 'desktop',
      platform: 'macOS',
      model: 'Mac',
    })

    const relaySeed = await newRelaySeed()
    const relayKey = await importRelayKey(relaySeed)
    const rId = await relayHostId(relayKey.publicKey)

    const relays = new FakeRelays()
    relays.accounts.set('tok-host', 'acc-1')
    relays.accounts.set('tok-device', 'acc-1')
    relays.relay(MAIN).features = [DRAIN_FEATURE]
    if (options.hasRegional) {
      relays.relay(REGIONAL).features = [DRAIN_FEATURE]
    }
    const ownAccessKey = 'krk_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'
    if (options.hasOwn) {
      relays.relay(OWN).useAccessKey(ownAccessKey)
      relays.relay(OWN).features = [...relays.relay(OWN).features, DRAIN_FEATURE]
    }

    const router = new DataLaneRouter()
    router.registerCore('sync', (req) => {
      const s = req.accept()
      s.onData((chunk) => {
        s.consume(chunk.byteLength)
        void s.write(chunk)
      })
      s.onEnd(() => void s.end())
    })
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
      activity,
      pairing: new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [],
        send: () => {},
      }),
      host: { name: 'Host', platform: process.platform, version: '1.0.0-test' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: options.controlLane
        ? async () => {
            const [agentSide] = memoryPorts()
            return agentSide
          }
        : async () => null,
      dataLaneRouter: router,
      changed: () => {},
      log,
    })

    const mainOrigin = relayOrigin(MAIN)
    const regionalGroup = options.regionalGroup ?? 'community'
    const officialPlan =
      options.hasRegional && options.regionalOnline !== false
        ? [
            { id: 'main', url: MAIN },
            { id: 'sg', url: REGIONAL, bulk: true, group: regionalGroup },
          ]
        : [{ id: 'main', url: MAIN }]

    const relayHost = new RelayHost({
      id: rId,
      key: relayKey,
      main: MAIN,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: (socket, origin) => {
        const via: AcceptVia =
          mainOrigin !== null && relayOrigin(origin) === mainOrigin
            ? 'main-relay'
            : regionalGroup === 'official'
              ? 'official-relay'
              : 'community-relay'
        void webSocketTransport(socket, true).then((transport) => server.accept(transport, via))
      },
      changed: () => {},
      log,
    })
    relayHost.setToken('tok-host')
    relayHost.setPlan(officialPlan)
    relayHost.start()

    let ownHost: RelayHost | null = null
    if (options.hasOwn) {
      ownHost = new RelayHost({
        id: rId,
        key: relayKey,
        main: OWN,
        own: { id: 'own', url: OWN },
        openSocket: relays.openSocket,
        fetchInfo: relays.fetchInfo,
        accepted: (socket) => {
          void webSocketTransport(socket, true).then((transport) =>
            server.accept(transport, 'own-relay'),
          )
        },
        changed: () => {},
        log,
      })
      ownHost.setToken(ownAccessKey)
      ownHost.start()
    }

    await vi.waitFor(() => {
      for (const r of officialPlan) {
        expect(relays.relay(r.url).hosts.has(rId)).toBe(true)
      }
      if (options.hasOwn) {
        expect(relays.relay(OWN).hosts.has(rId)).toBe(true)
      }
    })

    let rankedList: RankedRegion[] =
      options.rankedIncludesRegional && options.hasRegional
        ? [
            { id: 'sg', url: REGIONAL, rtt: 30, bulk: true, group: regionalGroup },
            { id: 'main', url: MAIN, rtt: 80 },
          ]
        : [{ id: 'main', url: MAIN, rtt: 80 }]

    const regions: ClientRegions = {
      hostRegions: async () => {},
      ranked: () => rankedList,
      rankedForData: () => ({
        regions: rankedList,
        fallbackRateLimited: !rankedList.some((r) => r.bulk),
      }),
      regionBulk: (url) => rankedList.some((r) => r.url === url && r.bulk === true),
      regionGroup: (url) =>
        url === MAIN ? 'main' : (rankedList.find((r) => r.url === url)?.group ?? 'community'),
      preferMessage: () => null,
      dialed: () => {},
      drained: () => {},
      allowed: (urls) => urls,
    }

    const knownHost = (await hosts.add({
      publicKey: base64(hostKey.publicKey),
      name: 'Host',
      platform: process.platform,
      version: '1.0.0-test',
      addresses: [],
      relay: {
        id: rId,
        urls: [MAIN],
        ...(options.hasOwn ? { own: { url: OWN } } : {}),
      },
      deviceName: 'Client',
    }))!

    const client = new HostClient({
      key: deviceKey,
      hosts,
      client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
      name: () => 'Client',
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
      connect: async () => {
        throw new Error('ECONNREFUSED')
      },
    })

    cleanups.push(async () => {
      await client.stop()
      relayHost.stop()
      ownHost?.stop()
      await server.stop('stopping')
      await rm(dir, { recursive: true, force: true })
    })

    return {
      relays,
      client,
      knownHost,
      setRanked: (next: RankedRegion[]) => {
        rankedList = next
      },
    }
  }

  it('classifies sh.kettu.remote-desktop targets as no-community while allowing core:sync', () => {
    expect(
      dataLaneRelayPolicy({
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
      }),
    ).toBe('no-community')
    expect(
      dataLaneRelayPolicy({
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
      }),
    ).toBe('no-community')
    expect(dataLaneRelayPolicy({ kind: 'core', service: 'sync' })).toBe('any')
    expect(
      disallowsMainOfficialRelay({
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
      }),
    ).toBe(true)
    expect(disallowsMainOfficialRelay({ kind: 'core', service: 'sync' })).toBe(false)
    expect(
      disallowsMainOfficialRelay({ kind: 'plugin', pluginId: 'other.plugin', channel: 'rpc' }),
    ).toBe(false)
  })

  it('allows core:sync to fall back to client.main while rejecting remote-desktop without ever dialing client.main', async () => {
    const env = await setupRelayClient({ hasRegional: false })

    // 1) core:sync falls back to MAIN and succeeds.
    const syncStream = await env.client.openDataStream(env.knownHost.id, {
      kind: 'core',
      service: 'sync',
    })
    const syncLane = env.client.dataLane(env.knownHost.id)!
    expect(syncLane.via).toMatchObject({ relay: MAIN })
    expect(syncLane.viaMainRelay).toBe(true)

    const mainSocketsBefore = env.relays.relay(MAIN).sockets.length

    // 2) sh.kettu.remote-desktop must NOT reuse the MAIN lane and must NOT dial MAIN.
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
    expect((caught as PortRequestError).code).toBe('restricted')
    expect(env.relays.relay(MAIN).sockets.length).toBe(mainSocketsBefore)

    // 3) Existing core:sync stream over MAIN continues working uninterrupted.
    const syncRead = readStreamAll(syncStream)
    await syncStream.write(new TextEncoder().encode('still-alive'))
    await syncStream.end()
    expect(new TextDecoder().decode(await syncRead)).toBe('still-alive')
  })

  it('excludes community and main relays for remote-desktop while allowing core:sync over community relay', async () => {
    const env = await setupRelayClient({
      hasRegional: true,
      regionalGroup: 'community',
      regionalOnline: true,
      rankedIncludesRegional: true,
    })

    // 1) core:sync connects via the community regional relay as usual.
    const syncStream = await env.client.openDataStream(env.knownHost.id, {
      kind: 'core',
      service: 'sync',
    })
    const syncLane = env.client.dataLane(env.knownHost.id)!
    expect(syncLane.via).toMatchObject({ relay: REGIONAL })
    expect(syncLane.viaCommunityRelay).toBe(true)
    expect(syncLane.viaMainRelay).toBe(false)
    expect(syncLane.routeKind).toBe('community-relay')

    const mainSocketsBefore = env.relays.relay(MAIN).sockets.length
    const regionalSocketsBefore = env.relays.relay(REGIONAL).sockets.length

    // 2) sh.kettu.remote-desktop MUST NOT reuse the community lane and MUST NOT dial MAIN or COMMUNITY!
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
    expect((caught as PortRequestError).code).toBe('restricted')
    expect(env.relays.relay(MAIN).sockets.length).toBe(mainSocketsBefore)
    expect(env.relays.relay(REGIONAL).sockets.length).toBe(regionalSocketsBefore)

    // 3) Existing core:sync stream over community REGIONAL continues working uninterrupted.
    const syncRead = readStreamAll(syncStream)
    await syncStream.write(new TextEncoder().encode('drain-ok'))
    await syncStream.end()
    expect(new TextDecoder().decode(await syncRead)).toBe('drain-ok')
  })

  it('allows remote-desktop over paid official-relay while never dialing main-relay', async () => {
    const env = await setupRelayClient({
      hasRegional: true,
      regionalGroup: 'official',
      regionalOnline: true,
      rankedIncludesRegional: true,
    })
    const mainSocketsBefore = env.relays.relay(MAIN).sockets.length

    const videoStream = await env.client.openDataStream(env.knownHost.id, {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_PLUGIN_ID,
      channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
    })
    const lane = env.client.dataLane(env.knownHost.id)!
    expect(lane.via).toMatchObject({ relay: REGIONAL })
    expect(lane.viaOfficialRelay).toBe(true)
    expect(lane.viaCommunityRelay).toBe(false)
    expect(lane.viaMainRelay).toBe(false)
    expect(lane.routeKind).toBe('official-relay')
    expect(env.relays.relay(MAIN).sockets.length).toBe(mainSocketsBefore)

    const read = readStreamAll(videoStream)
    await videoStream.write(Uint8Array.of(7, 8, 9))
    await videoStream.end()
    expect(Array.from(await read)).toEqual([7, 8, 9])
  })

  it('never falls back to community or main relay for remote-desktop when an official relay is unreachable', async () => {
    const env = await setupRelayClient({
      hasRegional: true,
      regionalGroup: 'community',
      regionalOnline: false,
      rankedIncludesRegional: true,
    })
    const mainSocketsBefore = env.relays.relay(MAIN).sockets.length
    const regionalSocketsBefore = env.relays.relay(REGIONAL).sockets.length

    await expect(
      env.client.openDataStream(env.knownHost.id, {
        kind: 'plugin',
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
      }),
    ).rejects.toMatchObject({ code: 'restricted' })

    expect(env.relays.relay(MAIN).sockets.length).toBe(mainSocketsBefore)
    expect(env.relays.relay(REGIONAL).sockets.length).toBe(regionalSocketsBefore)
  })

  it('allows remote-desktop over a self-hosted own-relay even when official relays are present', async () => {
    const env = await setupRelayClient({
      hasRegional: true,
      regionalOnline: true,
      rankedIncludesRegional: true,
      hasOwn: true,
    })
    const mainSocketsBefore = env.relays.relay(MAIN).sockets.length
    const regionalSocketsBefore = env.relays.relay(REGIONAL).sockets.length

    const videoStream = await env.client.openDataStream(env.knownHost.id, {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_PLUGIN_ID,
      channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
    })
    const lane = env.client.dataLane(env.knownHost.id)!
    expect(lane.via).toMatchObject({ relay: OWN, own: true })
    expect(lane.viaOfficialRelay).toBe(false)
    expect(lane.viaMainRelay).toBe(false)
    expect(lane.routeKind).toBe('own-relay')
    expect(env.relays.relay(MAIN).sockets.length).toBe(mainSocketsBefore)
    expect(env.relays.relay(REGIONAL).sockets.length).toBe(regionalSocketsBefore)

    const read = readStreamAll(videoStream)
    await videoStream.write(Uint8Array.of(10, 20, 30))
    await videoStream.end()
    expect(Array.from(await read)).toEqual([10, 20, 30])
  })

  it('reports live Control Lane routeKind and supportsDataLane via hostRouteInfo', async () => {
    const env = await setupRelayClient({
      hasRegional: true,
      regionalGroup: 'official',
      regionalOnline: true,
      rankedIncludesRegional: true,
      hasOwn: true,
      controlLane: true,
    })

    // Offline before start(): routeKind is null and supportsDataLane is false.
    expect(env.client.hostRouteInfo(env.knownHost.id)).toMatchObject({
      online: false,
      supportsDataLane: false,
      routeKind: null,
    })

    env.client.start()
    await vi.waitFor(() => {
      const info = env.client.hostRouteInfo(env.knownHost.id)
      expect(info.online).toBe(true)
      expect(info.supportsDataLane).toBe(true)
      expect(info.onBlockedRdRelay).toBe(false)
      expect(['own-relay', 'official-relay']).toContain(info.routeKind)
    })

    await env.client.stop()
    expect(env.client.hostRouteInfo(env.knownHost.id)).toMatchObject({
      online: false,
      supportsDataLane: false,
      routeKind: null,
    })
  })
})
