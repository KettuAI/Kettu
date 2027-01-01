// 独立数据面（Data Lane）端到端测试：
// 覆盖 Noise_IK `role: 'data'` 握手、DataLaneRouter 路由分派、60 秒空闲自动断开、
// 满载数据面对控制面 RPC 与保活心跳的零阻塞隔离，以及直连/`bulk` 中继/回落限速/`drain` 切路。

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PortChannel } from '@shared/port-channel'
import type { Channel, ChannelMessage } from '@shared/remote/channel'
import { DATA_LANE_FEATURE, DATA_LANE_IDLE_MS } from '@shared/remote/data-lane'
import type { PairedDevice } from '@shared/remote/device'
import type { DeviceChannel } from '@shared/remote/device-channel'
import { FakeRelays } from '@shared/remote/fake-relay'
import type { KeepaliveTimings } from '@shared/remote/keepalive'
import { generateKeyPair } from '@shared/remote/noise'
import { PROTOCOL_VERSION, type Welcome } from '@shared/remote/protocol'
import {
  DRAIN_FEATURE,
  encodeRelayBytes,
  importRelayKey,
  newRelaySeed,
  relayHostId,
} from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import type { RankedRegion } from '@shared/remote/relay-regions'
import type { MuxStream } from '@shared/remote/stream-mux'
import type { Transport } from '@shared/remote/transport'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import { ActivityLog } from './activity'
import { HostClient, type ClientRegions } from './client'
import { ClientDataLane, DataLaneRouter, HostDataLane } from './data-lane'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { connectDevice } from './testing/device'
import { memoryPorts, memoryTransports } from './testing/memory'

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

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

async function setupPair(
  options: {
    dataLaneIdleMs?: number
    keepalive?: KeepaliveTimings
    directConnect?: boolean
    account?: string
    clientAccount?: string
  } = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-datalane-'))
  const logs: string[] = []
  const log = (level: string, message: string) => logs.push(`${level}: ${message}`)

  const hostDir = path.join(dir, 'host')
  const clientDir = path.join(dir, 'client')
  const [devices, activity, hosts] = await Promise.all([
    DeviceStore.load(hostDir, log),
    ActivityLog.load(hostDir, log),
    HostStore.load(clientDir, log),
  ])
  const hostKey = await generateKeyPair()
  const deviceKey = await generateKeyPair()
  const paired = (await devices.add({
    publicKey: base64(deviceKey.publicKey),
    name: 'Laptop',
    kind: 'desktop',
    platform: 'macOS',
    model: 'MacBook Pro',
  }))!

  const pairing = new PairingCodes({
    hostKey: hostKey.publicKey,
    addresses: () => [{ host: '127.0.0.1', port: 47821 }],
    send: () => {},
  })

  let openAgentPortCalls = 0
  let serverChanged = 0
  let clientChanged = 0
  const agentEnds: PortChannel[] = []
  const router = new DataLaneRouter()

  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity,
    pairing,
    host: { name: 'BuildBox', platform: process.platform, version: '1.0.0-test' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => {
      openAgentPortCalls++
      const [remoteEnd, agentEnd] = memoryPorts()
      agentEnds.push(agentEnd)
      // 模拟极简控制面 RPC 应答，用于验证高负载数据面不阻塞控制面。
      agentEnd.onMessage((msg) => {
        const req = msg as { type?: string; id?: number; method?: string; params?: unknown }
        if (req.type === 'request' && typeof req.id === 'number') {
          agentEnd.send({
            type: 'response',
            id: req.id,
            result: { echo: req.params, method: req.method },
          })
        }
      })
      return remoteEnd
    },
    dataLaneRouter: router,
    dataLaneIdleMs: options.dataLaneIdleMs,
    keepalive: options.keepalive,
    account: () => options.account ?? null,
    changed: () => {
      serverChanged++
    },
    log,
  })

  const knownHost = (await hosts.add({
    publicKey: base64(hostKey.publicKey),
    name: 'BuildBox',
    platform: process.platform,
    version: '1.0.0-test',
    addresses: options.directConnect === false ? [] : [{ host: '127.0.0.1', port: 47821 }],
    deviceName: 'Laptop',
  }))!

  const client = new HostClient({
    key: deviceKey,
    hosts,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
    name: () => 'Laptop',
    account: () => options.clientAccount ?? options.account ?? null,
    changed: () => {
      clientChanged++
    },
    pairing: () => {},
    log,
    networkCheckMs: null,
    dataLaneIdleMs: options.dataLaneIdleMs,
    keepalive: options.keepalive,
    connect: async () => {
      const [deviceSide, hostSide] = memoryTransports()
      server.accept(hostSide, 'direct')
      return deviceSide
    },
  })

  cleanups.push(async () => {
    await client.stop()
    await server.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })

  return {
    dir,
    server,
    client,
    router,
    devices,
    hosts,
    hostKey,
    deviceKey,
    paired,
    knownHost,
    getOpenAgentPortCalls: () => openAgentPortCalls,
    getServerChanged: () => serverChanged,
    getClientChanged: () => clientChanged,
    agentEnds,
    logs,
  }
}

describe('端到端 Data Lane 握手、路由与安全隔离', () => {
  it('完成 Noise_IK role=data 握手并按优先级分派到 DataLaneRouter，且绝不创建控制面会话', async () => {
    const env = await setupPair()

    // 验证控制面 welcome 声明 data-lane 能力
    const [ctrlDev, ctrlHost] = memoryTransports()
    env.server.accept(ctrlHost, 'direct')
    const ctrl = await connectDevice({
      transport: ctrlDev,
      hostKey: env.hostKey.publicKey,
      key: env.deviceKey,
      hello: { protocol: { min: 1, max: PROTOCOL_VERSION } },
    })
    const ctrlWelcome = (await ctrl.first) as { features: string[] }
    expect(ctrlWelcome.features).toContain(DATA_LANE_FEATURE)
    ctrl.close()
    await vi.waitFor(() => expect(env.server.online()).toEqual([]))

    const callsBeforeData = env.getOpenAgentPortCalls()

    // 注册核心服务、精确插件、插件级通配与全局插件通配
    const dispatched: string[] = []
    env.router.registerCore('sync', (req) => {
      dispatched.push(`core:sync:${req.device.id}:${req.via}:${String(req.meta?.tag ?? '')}`)
      const stream = req.accept()
      stream.onData((chunk) => {
        stream.consume(chunk.length)
        void stream.write(chunk)
      })
      stream.onEnd(() => void stream.end())
    })
    const unregisterExact = env.router.registerPlugin('drop', 'files', (req) => {
      dispatched.push('plugin:drop:files')
      const s = req.accept()
      void s.write(new TextEncoder().encode('exact-drop')).then(() => s.end())
    })
    env.router.registerPluginWildcard((req) => {
      dispatched.push(`plugin-wildcard:${req.target.kind === 'plugin' ? req.target.channel : ''}`)
      const s = req.accept()
      void s.write(new TextEncoder().encode('drop-wildcard')).then(() => s.end())
    }, 'drop')
    env.router.registerPluginWildcard((req) => {
      if (req.target.kind === 'plugin' && req.target.pluginId === 'blocked-plugin') {
        req.reject({ code: 'forbidden', message: 'Permission remote.stream missing' })
        return
      }
      dispatched.push(
        `global-wildcard:${req.target.kind === 'plugin' ? `${req.target.pluginId}:${req.target.channel}` : ''}`,
      )
      const s = req.accept()
      void s.write(new TextEncoder().encode('global-bus')).then(() => s.end())
    })

    // 1) core:sync 双向回声
    const syncStream = await env.client.openDataStream(
      env.knownHost.id,
      { kind: 'core', service: 'sync' },
      { tag: 'snap-1' },
    )
    const echoPromise = readStreamAll(syncStream)
    await syncStream.write(new TextEncoder().encode('hello-data-lane'))
    await syncStream.end()
    expect(new TextDecoder().decode(await echoPromise)).toBe('hello-data-lane')

    // 验证完全不触发 openAgentPort，也不产生控制面会话
    expect(env.getOpenAgentPortCalls()).toBe(callsBeforeData)
    expect(env.server.online()).toEqual([])
    expect(env.server.dataLaneCount(env.paired.id)).toBe(1)
    expect(env.client.dataLaneCount(env.knownHost.id)).toBe(1)

    // 2) 插件路由优先级：精确 > 插件通配 > 全局通配
    const exactStream = await env.client.openDataStream(env.knownHost.id, {
      kind: 'plugin',
      pluginId: 'drop',
      channel: 'files',
    })
    await exactStream.end()
    expect(new TextDecoder().decode(await readStreamAll(exactStream))).toBe('exact-drop')

    unregisterExact()
    const pluginWildStream = await env.client.openDataStream(env.knownHost.id, {
      kind: 'plugin',
      pluginId: 'drop',
      channel: 'files',
    })
    await pluginWildStream.end()
    expect(new TextDecoder().decode(await readStreamAll(pluginWildStream))).toBe('drop-wildcard')

    const globalWildStream = await env.client.openDataStream(env.knownHost.id, {
      kind: 'plugin',
      pluginId: 'dev-tunnel',
      channel: 'tcp/3000',
    })
    await globalWildStream.end()
    expect(new TextDecoder().decode(await readStreamAll(globalWildStream))).toBe('global-bus')

    // 3) 处理器拒绝与未注册核心服务分别返回 forbidden 与 unavailable
    await expect(
      env.client.openDataStream(env.knownHost.id, {
        kind: 'plugin',
        pluginId: 'blocked-plugin',
        channel: 'any',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    await expect(
      env.client.openDataStream(env.knownHost.id, { kind: 'core', service: 'inbox' }),
    ).rejects.toMatchObject({ code: 'unavailable' })

    expect(dispatched).toEqual([
      `core:sync:${env.paired.id}:direct:snap-1`,
      'plugin:drop:files',
      'plugin-wildcard:files',
      'global-wildcard:dev-tunnel:tcp/3000',
    ])

    // 4) 移除设备时立即关闭该设备的服务端与客户端数据面连接
    await env.server.removeDevice(env.paired.id)
    await vi.waitFor(() => {
      expect(env.server.dataLaneCount(env.paired.id)).toBe(0)
      expect(env.client.dataLaneCount(env.knownHost.id)).toBe(0)
    })
  })

  it('配对握手阶段禁止直接建立 role=data 数据面连接', async () => {
    const env = await setupPair()
    const freshKey = await generateKeyPair()
    env.server.options.pairing.open(1)
    const code = env.server.options.pairing.current()!
    const [devSide, hostSide] = memoryTransports()
    env.server.accept(hostSide, 'direct')
    const dev = await connectDevice({
      transport: devSide,
      hostKey: env.hostKey.publicKey,
      key: freshKey,
      psk: code.secret,
      hello: {
        protocol: { min: 1, max: PROTOCOL_VERSION },
        role: 'data',
        device: { name: 'Intruder', model: 'Test' },
      },
    })
    expect(await dev.closing).toEqual({ type: 'closing', reason: 'invalid' })
    expect(env.server.dataLaneCount()).toBe(0)
  })
})

describe('Data Lane 60 秒空闲回收与透明重建', () => {
  it('默认 60 秒空闲阈值：有活跃流时不回收，零活跃流满 60 秒准确触发双端断开（假时钟）', async () => {
    expect(DATA_LANE_IDLE_MS).toBe(60_000)
    vi.useFakeTimers()

    const router = new DataLaneRouter()
    router.registerCore('sync', (req) => {
      const s = req.accept()
      s.onEnd(() => void s.end())
    })

    // 使用纯同步内存通道直连 ClientDataLane 与 HostDataLane，避开假时钟与异步 WebCrypto 线程池竞态。
    let clientJsonListener: ((value: unknown) => void) | null = null
    let clientBytesListener: ((stream: number, data: Uint8Array) => void) | null = null
    let resolveClientClosed!: () => void
    const clientClosed = new Promise<void>((resolve) => {
      resolveClientClosed = resolve
    })
    let transportClosed = false
    const closePair = (): void => {
      if (transportClosed) return
      transportClosed = true
      resolveClientClosed()
      hostLane.end()
    }

    const hostChannel = {
      send: async (message: ChannelMessage) => {
        if (transportClosed) return
        if (message.kind === 'json') clientJsonListener?.(message.value)
        else clientBytesListener?.(message.stream, message.data)
      },
    } as unknown as Channel
    const hostTransport = {
      buffered: () => 0,
      drained: () => Promise.resolve(),
      close: closePair,
    } as unknown as Transport
    const clientChannel: DeviceChannel = {
      handshakeHash: new Uint8Array(32),
      handshakeMs: 0,
      onMessage: (listener) => {
        clientJsonListener = listener
      },
      onBytes: (listener) => {
        clientBytesListener = listener
      },
      closed: clientClosed,
      send: async (value) => {
        if (transportClosed) return
        hostLane.receive({ kind: 'json', value })
      },
      sendBytes: async (stream, data) => {
        if (transportClosed) return
        hostLane.receive({ kind: 'bytes', stream, data })
      },
      buffered: () => 0,
      drained: () => Promise.resolve(),
      close: closePair,
    }

    const device: PairedDevice = {
      id: 'dev-idle-1',
      publicKey: 'pk-idle-1',
      name: 'Laptop',
      kind: 'desktop',
      platform: 'macOS',
      model: 'MacBook Pro',
      addedAt: 0,
      lastConnectedAt: null,
      account: null,
    }
    const welcome: Welcome = {
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      host: { name: 'BuildBox', platform: process.platform, version: '1.0.0-test' },
      features: [DATA_LANE_FEATURE],
      role: 'owner',
      device: { id: device.id, name: device.name },
      terminal: false,
      addresses: [],
    }
    const keepalive: KeepaliveTimings = { quietMs: 600_000, answerMs: 60_000 }
    let hostEnded = 0
    let clientEnded = 0

    const hostLane = new HostDataLane({
      device,
      via: 'direct',
      version: PROTOCOL_VERSION,
      channel: hostChannel,
      transport: hostTransport,
      router,
      log: () => {},
      keepalive,
      onEnded: () => {
        hostEnded++
      },
    })
    const clientLane = new ClientDataLane({
      hostId: 'host-idle-1',
      channel: clientChannel,
      via: { address: { host: '127.0.0.1', port: 47821 } },
      welcome,
      rateLimited: false,
      rateLimiter: null,
      log: () => {},
      keepalive,
      onEnded: () => {
        clientEnded++
      },
    })
    cleanups.push(async () => {
      clientLane.close()
      hostLane.end()
    })

    // 活跃流持有 120 秒（2 倍默认空闲阈值），双端绝不断开。
    const stream = await clientLane.openStream({ kind: 'core', service: 'sync' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(clientLane.closed).toBe(false)
    expect(hostLane.isClosed).toBe(false)

    // 结束活跃流后，59,999ms 仍存活，满 60,000ms 双端自动断开。
    await stream.end()
    await stream.done
    await vi.advanceTimersByTimeAsync(DATA_LANE_IDLE_MS - 1)
    expect(clientLane.closed).toBe(false)
    expect(hostLane.isClosed).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(clientLane.closed).toBe(true)
    expect(hostLane.isClosed).toBe(true)
    expect(clientEnded).toBe(1)
    expect(hostEnded).toBe(1)
  })

  it('端到端空闲回收：有活跃流时不回收，零活跃流超时后自动断开并在下次开流时透明重建', async () => {
    const idleMs = 250
    const env = await setupPair({ dataLaneIdleMs: idleMs })
    env.router.registerCore('sync', (req) => {
      const s = req.accept()
      s.onData((chunk) => {
        s.consume(chunk.length)
        void s.write(chunk)
      })
      s.onEnd(() => void s.end())
    })

    const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    const waitUntil = async (cond: () => boolean, timeoutMs = 10_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (!cond()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
        await sleep(15)
      }
    }

    // 开启一条长流并持有超过空闲阈值（450ms > 250ms），验证期间绝不断开。
    const stream1 = await env.client.openDataStream(env.knownHost.id, {
      kind: 'core',
      service: 'sync',
    })
    const lane1 = env.client.dataLane(env.knownHost.id)
    expect(lane1).not.toBeNull()
    expect(env.server.dataLaneCount(env.paired.id)).toBe(1)

    await sleep(450)
    expect(lane1?.closed).toBe(false)
    expect(env.server.dataLaneCount(env.paired.id)).toBe(1)

    // 结束该流使活跃流数归零：初始仍存活，超过 idleMs 后双端自动断开连接。
    await stream1.end()
    await stream1.done
    expect(lane1?.closed).toBe(false)
    expect(env.client.dataLaneCount(env.knownHost.id)).toBe(1)
    expect(env.server.dataLaneCount(env.paired.id)).toBe(1)

    await waitUntil(
      () =>
        lane1?.closed === true &&
        env.client.dataLaneCount(env.knownHost.id) === 0 &&
        env.server.dataLaneCount(env.paired.id) === 0,
    )

    // 再次调用 openDataStream 透明重建一条全新的数据面连接并成功回显传输。
    const stream2 = await env.client.openDataStream(env.knownHost.id, {
      kind: 'core',
      service: 'sync',
    })
    const lane2 = env.client.dataLane(env.knownHost.id)
    expect(lane2).not.toBeNull()
    expect(lane2).not.toBe(lane1)

    const echoPromise = readStreamAll(stream2)
    await stream2.write(new TextEncoder().encode('after-idle-reconnect'))
    await stream2.end()
    const echoed = await echoPromise
    expect(new TextDecoder().decode(echoed)).toBe('after-idle-reconnect')
  })
})

describe('Data Lane 与 Control Lane 物理隔离验证', () => {
  it('满载大流与背压阻塞的 Data Lane 不阻塞也不延迟 Control Lane RPC 和保活心跳', async () => {
    const env = await setupPair()

    // 建立一条控制面连接（模拟正常对话 RPC 与保活心跳）
    const [ctrlDev, ctrlHost] = memoryTransports()
    env.server.accept(ctrlHost, 'direct')
    const ctrl = await connectDevice({
      transport: ctrlDev,
      hostKey: env.hostKey.publicKey,
      key: env.deviceKey,
      hello: { protocol: { min: 1, max: PROTOCOL_VERSION } },
    })
    await ctrl.first

    // 在服务端挂载数据面处理器：一条慢流故意不消费制造背压，一条大流量流接收 1 MiB 数据
    let bulkReceived = 0
    let slowServerStream!: MuxStream
    env.router.registerCore('inbox', (req) => {
      const s = req.accept({ initWindow: req.meta?.slow ? 4096 : 128 * 1024 })
      if (req.meta?.slow) {
        slowServerStream = s
        s.onData(() => {
          // 故意不调用 consume，令发送端信用清零挂起
        })
      } else {
        s.onData((chunk) => {
          bulkReceived += chunk.length
          s.consume(chunk.length)
        })
        s.onEnd(() => void s.end())
      }
    })

    // 1) 在 Data Lane 上同时启动被背压冻结的慢流 + 1 MiB 满载大流
    const slowStream = await env.client.openDataStream(
      env.knownHost.id,
      { kind: 'core', service: 'inbox' },
      { slow: true },
    )
    const bulkStream = await env.client.openDataStream(
      env.knownHost.id,
      { kind: 'core', service: 'inbox' },
      { slow: false },
    )

    const slowBlockedWrite = slowStream.write(new Uint8Array(16 * 1024)).catch(() => {})
    const bulkPayload = new Uint8Array(1024 * 1024)
    for (let i = 0; i < bulkPayload.length; i += 4096) bulkPayload[i] = i & 0xff
    const bulkTransfer = bulkStream.write(bulkPayload).then(() => bulkStream.end())

    // 2) 在 Data Lane 满载并发运行期间，连续通过控制面发送 10 轮 RPC 与保活 ping
    const rpcPromises = Array.from({ length: 10 }, (_, idx) =>
      ctrl.port.request('sessions.list', { seq: idx } as never),
    )
    const pingPongsBefore = ctrl.keepalive.length
    await ctrl.send({ type: 'ping' })
    await ctrl.send({ type: 'ping' })

    const rpcResults = await Promise.all(rpcPromises)
    expect(rpcResults).toHaveLength(10)
    await vi.waitFor(() => {
      const pongs = ctrl.keepalive.slice(pingPongsBefore).filter((k) => k === 'pong')
      expect(pongs.length).toBeGreaterThanOrEqual(2)
    })

    // 3) 慢流仍处于背压状态，大流顺利完成全部 1 MiB 写入，随后释放慢流
    await bulkTransfer
    await bulkStream.done
    expect(bulkReceived).toBe(bulkPayload.length)
    expect(slowStream.sendCredit).toBe(0)

    await slowStream.cancel()
    await slowServerStream.done
    await slowBlockedWrite
    ctrl.close()
  })
})

describe('Data Lane 选路优先级、bulk 节点优先、drain 切路与无 bulk 回落限速', () => {
  const MAIN = 'https://relay.kettu.sh'
  const FAST_STD = 'https://std.relay.kettu.sh'
  const BULK_1 = 'https://bulk-1.relay.kettu.sh'
  const BULK_2 = 'https://bulk-2.relay.kettu.sh'

  async function setupRelayCluster(options: {
    hasBulkNodes: boolean
    directReachable?: boolean
    directHeadStartMs?: number
  }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-datalane-relay-'))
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
      model: 'MacBook',
    })

    const relays = new FakeRelays()
    relays.accounts.set('tok-host', 'acc-1')
    relays.accounts.set('tok-device', 'acc-1')
    for (const origin of [MAIN, FAST_STD, BULK_1, BULK_2]) {
      const r = relays.relay(origin)
      r.features = [DRAIN_FEATURE]
    }

    const relayKey = await importRelayKey(await newRelaySeed())
    const rId = await relayHostId(relayKey.publicKey)

    const router = new DataLaneRouter()
    router.registerCore('forward', (req) => {
      const s = req.accept()
      s.onData((chunk) => {
        s.consume(chunk.length)
        void s.write(chunk)
      })
      s.onEnd(() => void s.end())
    })

    const server = new RemoteServer({
      staticKey: hostKey,
      devices,
      activity,
      pairing: new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [],
        send: () => {},
      }),
      host: { name: 'RelayHost', platform: process.platform, version: '1.0.0-test' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: async () => null,
      dataLaneRouter: router,
      changed: () => {},
      log,
    })

    // 主机登录全部相关官方中继区域
    const hostRegionsList = options.hasBulkNodes
      ? [
          { id: 'main', url: MAIN },
          { id: 'std', url: FAST_STD },
          { id: 'bulk-1', url: BULK_1, bulk: true },
          { id: 'bulk-2', url: BULK_2, bulk: true },
        ]
      : [
          { id: 'main', url: MAIN },
          { id: 'std', url: FAST_STD },
        ]

    const relayHost = new RelayHost({
      id: rId,
      key: relayKey,
      main: MAIN,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: (socket) => {
        void webSocketTransport(socket, true).then((transport) =>
          server.accept(transport, 'official-relay'),
        )
      },
      changed: () => {},
      log,
    })
    relayHost.setToken('tok-host')
    relayHost.setPlan(hostRegionsList)
    relayHost.start()
    await vi.waitFor(() => {
      for (const r of hostRegionsList) {
        expect(relays.relay(r.url).hosts.has(rId)).toBe(true)
      }
    })

    const drainedUrls = new Set<string>()
    const allRanked: RankedRegion[] = options.hasBulkNodes
      ? [
          { id: 'std', url: FAST_STD, rtt: 10 },
          { id: 'bulk-1', url: BULK_1, rtt: 35, bulk: true },
          { id: 'bulk-2', url: BULK_2, rtt: 50, bulk: true },
          { id: 'main', url: MAIN, rtt: 80 },
        ]
      : [
          { id: 'std', url: FAST_STD, rtt: 10 },
          { id: 'main', url: MAIN, rtt: 80 },
        ]

    const regions: ClientRegions = {
      hostRegions: async () => {},
      ranked: () => {
        const active = allRanked.filter((r) => !drainedUrls.has(r.url))
        const draining = allRanked.filter((r) => drainedUrls.has(r.url))
        return [...active, ...draining]
      },
      rankedForData: () => {
        const activeBulk = allRanked.filter((r) => r.bulk === true && !drainedUrls.has(r.url))
        const drainingBulk = allRanked.filter((r) => r.bulk === true && drainedUrls.has(r.url))
        if (activeBulk.length > 0) {
          return { regions: [...activeBulk, ...drainingBulk], fallbackRateLimited: false }
        }
        const active = allRanked.filter((r) => !drainedUrls.has(r.url))
        const draining = allRanked.filter((r) => drainedUrls.has(r.url))
        return { regions: [...active, ...draining], fallbackRateLimited: true }
      },
      regionBulk: (url) => allRanked.some((r) => r.url === url && r.bulk === true),
      preferMessage: () => null,
      dialed: () => {},
      drained: (url) => {
        drainedUrls.add(url)
      },
      allowed: (urls) => urls,
    }

    const knownHost = (await hosts.add({
      publicKey: base64(hostKey.publicKey),
      name: 'RelayHost',
      platform: process.platform,
      version: '1.0.0-test',
      addresses: options.directReachable ? [{ host: '127.0.0.1', port: 47821 }] : [],
      relay: { id: rId, urls: hostRegionsList.map((r) => r.url) },
      deviceName: 'Client',
    }))!

    let directCalls = 0
    const client = new HostClient({
      key: deviceKey,
      hosts,
      client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
      name: () => 'Client',
      changed: () => {},
      pairing: () => {},
      log,
      networkCheckMs: null,
      // 给予充足的直连优先窗口，避免高并发 CI 下 Noise 握手偶发超过 100ms 时提前触发中继竞速拨号
      dataLaneDirectHeadStartMs: options.directHeadStartMs ?? 2000,
      relay: {
        main: MAIN,
        token: () => 'tok-device',
        openSocket: relays.openSocket,
        regions,
      },
      connect: async () => {
        directCalls++
        if (!options.directReachable) throw new Error('ECONNREFUSED')
        const [devSide, hostSide] = memoryTransports()
        server.accept(hostSide, 'direct')
        return devSide
      },
    })

    cleanups.push(async () => {
      await client.stop()
      relayHost.stop()
      await server.stop('stopping')
      await rm(dir, { recursive: true, force: true })
    })

    return {
      relays,
      client,
      server,
      knownHost,
      drainedUrls,
      getDirectCalls: () => directCalls,
      relayId: rId,
      relayPub: encodeRelayBytes(relayKey.publicKey),
    }
  }

  it('直连可用时优先走直连且不触碰官方中继', async () => {
    const env = await setupRelayCluster({ hasBulkNodes: true, directReachable: true })
    const socketsBefore =
      env.relays.relay(BULK_1).sockets.length + env.relays.relay(FAST_STD).sockets.length

    const stream = await env.client.openDataStream(env.knownHost.id, {
      kind: 'core',
      service: 'forward',
    })
    const lane = env.client.dataLane(env.knownHost.id)!
    expect('address' in lane.via).toBe(true)
    expect(lane.rateLimited).toBe(false)
    expect(env.getDirectCalls()).toBe(1)

    const socketsAfter =
      env.relays.relay(BULK_1).sockets.length + env.relays.relay(FAST_STD).sockets.length
    expect(socketsAfter).toBe(socketsBefore)
    await stream.end()
  })

  it('经官方中继时优先选择 bulk 节点，收到 drain 后存量流不中断且新流切往其他健康节点，无 bulk 时回落限速', async () => {
    const env = await setupRelayCluster({ hasBulkNodes: true, directReachable: false })

    // 1) 首条流优先走最快的 bulk 节点（bulk-1），即使常规节点 std 更低延迟（10ms vs 35ms）
    const stream1 = await env.client.openDataStream(env.knownHost.id, {
      kind: 'core',
      service: 'forward',
    })
    const lane1 = env.client.dataLane(env.knownHost.id)!
    expect(lane1.via).toMatchObject({ relay: BULK_1 })
    expect(lane1.rateLimited).toBe(false)

    // 2) 触发 bulk-1 排空（drain）：存量流 stream1 继续健康收发，但 activeLane 槽位已清空
    env.relays.relay(BULK_1).drain()
    await vi.waitFor(() => {
      expect(lane1.draining).toBe(true)
      expect(env.drainedUrls.has(BULK_1)).toBe(true)
      expect(env.client.dataLane(env.knownHost.id)).toBeNull()
    })
    expect(lane1.closed).toBe(false)

    // 3) 此时打开的新流立即绕开排空的 bulk-1，切往健康的 bulk-2（仍为非限速 bulk 节点）
    const stream2 = await env.client.openDataStream(env.knownHost.id, {
      kind: 'core',
      service: 'forward',
    })
    const lane2 = env.client.dataLane(env.knownHost.id)!
    expect(lane2).not.toBe(lane1)
    expect(lane2.via).toMatchObject({ relay: BULK_2 })
    expect(lane2.rateLimited).toBe(false)

    // 验证旧通道上的存量流 stream1 仍能完整跑完，且结束后旧排空连接立即自动关闭释放槽位！
    const echo1 = readStreamAll(stream1)
    await stream1.write(new TextEncoder().encode('drain-safe-payload'))
    await stream1.end()
    expect(new TextDecoder().decode(await echo1)).toBe('drain-safe-payload')
    await vi.waitFor(() => expect(lane1.closed).toBe(true))

    // 4) 再触发 bulk-2 也排空：此时无健康 bulk 节点，新流回落至常规节点 std 并自动启用保守限速！
    env.relays.relay(BULK_2).drain()
    await vi.waitFor(() => expect(lane2.draining).toBe(true))

    const stream3 = await env.client.openDataStream(env.knownHost.id, {
      kind: 'core',
      service: 'forward',
    })
    const lane3 = env.client.dataLane(env.knownHost.id)!
    expect(lane3.via).toMatchObject({ relay: FAST_STD })
    expect(lane3.rateLimited).toBe(true)

    const echo3 = readStreamAll(stream3)
    await stream3.write(new TextEncoder().encode('fallback-rate-limited'))
    await stream3.end()
    expect(new TextDecoder().decode(await echo3)).toBe('fallback-rate-limited')

    await stream2.end()
    await vi.waitFor(() => expect(lane2.closed).toBe(true))
  })

  it('无任何 bulk 节点时干净回落至常规官方节点并激活温和限速', async () => {
    const env = await setupRelayCluster({ hasBulkNodes: false, directReachable: false })
    const stream = await env.client.openDataStream(env.knownHost.id, {
      kind: 'core',
      service: 'forward',
    })
    const lane = env.client.dataLane(env.knownHost.id)!
    expect(lane.via).toMatchObject({ relay: FAST_STD })
    expect(lane.rateLimited).toBe(true)

    const echo = readStreamAll(stream)
    await stream.write(new TextEncoder().encode('regular-fallback-ok'))
    await stream.end()
    expect(new TextDecoder().decode(await echo)).toBe('regular-fallback-ok')
  })
})

describe('Data Lane 跨版本不支持 lane.open 快失败与脱敏诊断日志', () => {
  it('HostDataLane 对跨版本不支持的 lane.open 立即回发 unsupported ACK，记录脱敏日志且不泄露路径，畸形非 lane.open 不乱发 ACK', async () => {
    vi.useFakeTimers()

    const hostLogs: string[] = []
    const clientLogs: string[] = []
    const hostSent: ChannelMessage[] = []
    const clientSent: unknown[] = []
    let clientJsonListener: ((value: unknown) => void) | null = null
    const deliverToClient = (value: unknown): void => {
      clientJsonListener?.(value)
    }
    let rewriteNextOpenService: string | null = null

    let resolveClientClosed!: () => void
    const clientClosed = new Promise<void>((resolve) => {
      resolveClientClosed = resolve
    })
    let transportClosed = false
    const closePair = (): void => {
      if (transportClosed) return
      transportClosed = true
      resolveClientClosed()
      hostLane.end()
    }

    const hostChannel = {
      send: async (message: ChannelMessage) => {
        if (transportClosed) return
        hostSent.push(message)
        if (message.kind === 'json') deliverToClient(structuredClone(message.value))
      },
    } as unknown as Channel
    const hostTransport = {
      buffered: () => 0,
      drained: () => Promise.resolve(),
      close: closePair,
    } as unknown as Transport
    const clientChannel: DeviceChannel = {
      handshakeHash: new Uint8Array(32),
      handshakeMs: 0,
      onMessage: (listener) => {
        clientJsonListener = listener
      },
      onBytes: () => {},
      closed: clientClosed,
      send: async (value) => {
        if (transportClosed) return
        let wireValue = value
        if (
          rewriteNextOpenService !== null &&
          typeof value === 'object' &&
          value !== null &&
          (value as { type?: unknown }).type === 'lane.open'
        ) {
          const service = rewriteNextOpenService
          rewriteNextOpenService = null
          wireValue = {
            ...(value as Record<string, unknown>),
            target: { kind: 'core', service },
          }
        }
        clientSent.push(wireValue)
        hostLane.receive({ kind: 'json', value: wireValue })
      },
      sendBytes: async () => {},
      buffered: () => 0,
      drained: () => Promise.resolve(),
      close: closePair,
    }

    const device: PairedDevice = {
      id: 'dev-compat-1',
      publicKey: 'pk-compat-1',
      name: 'Laptop',
      kind: 'desktop',
      platform: 'macOS',
      model: 'MacBook Pro',
      addedAt: 0,
      lastConnectedAt: null,
      account: null,
    }
    const welcome: Welcome = {
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      host: { name: 'BuildBox', platform: process.platform, version: '1.0.0-test' },
      features: [DATA_LANE_FEATURE],
      role: 'owner',
      device: { id: device.id, name: device.name },
      terminal: false,
      addresses: [],
    }
    const keepalive: KeepaliveTimings = { quietMs: 600_000, answerMs: 60_000 }

    const hostLane = new HostDataLane({
      device,
      via: 'direct',
      version: PROTOCOL_VERSION,
      channel: hostChannel,
      transport: hostTransport,
      router: new DataLaneRouter(),
      log: (level, message) => hostLogs.push(`${level}: ${message}`),
      keepalive,
      onEnded: () => {},
    })
    const clientLane = new ClientDataLane({
      hostId: 'host-compat-1',
      channel: clientChannel,
      via: { address: { host: '127.0.0.1', port: 47821 } },
      welcome,
      rateLimited: false,
      rateLimiter: null,
      log: (level, message) => clientLogs.push(`${level}: ${message}`),
      keepalive,
      onEnded: () => {},
    })
    cleanups.push(async () => {
      clientLane.close()
      hostLane.end()
    })

    // 1) 新版客户端发起主机不支持的 core service，带敏感文件路径 meta：客户端毫秒级快失败（不触发 15s 超时）
    rewriteNextOpenService = 'future-transfer'
    await expect(
      clientLane.openStream(
        { kind: 'core', service: 'file-transfer' },
        { op: 'pull-file', path: '/Users/alice/.ssh/id_rsa', projectPath: '/Users/alice/secret' },
        { timeoutMs: 15_000 },
      ),
    ).rejects.toMatchObject({
      name: 'PortRequestError',
      code: 'unsupported',
      message: expect.stringMatching(
        /Unsupported data lane service "future-transfer".*update Kettu/i,
      ),
    })

    expect(hostSent).toEqual([
      {
        kind: 'json',
        value: {
          type: 'lane.ack',
          stream: 1,
          ok: false,
          error: {
            code: 'unsupported',
            message:
              'Unsupported data lane service "future-transfer". Please update Kettu on both client and host.',
          },
        },
      },
    ])
    expect(hostLogs).toContain(
      'warn: Rejected unsupported data lane message from device dev-compat-1 (type=lane.open target=core service=future-transfer reason=unsupported_core_service ack=unsupported)',
    )
    expect(hostLogs.join('\n')).not.toContain('/Users/alice')
    expect(hostLogs.join('\n')).not.toContain('id_rsa')
    expect(hostLogs.join('\n')).not.toContain('pull-file')
    expect(clientLane.activeStreams).toBe(0)
    expect(hostLane.activeStreams).toBe(0)

    // 2) 主机收到畸形非 lane.open 与错向 lane.open：绝不回发 ACK，且脱敏记录日志
    const sentBeforeMalformed = hostSent.length
    hostLane.receive({
      kind: 'json',
      value: { type: 'lane.future', stream: 3, path: '/Users/alice/secret.txt' },
    })
    hostLane.receive({
      kind: 'json',
      value: {
        type: 'lane.open',
        stream: 2,
        target: { kind: 'core', service: 'future-transfer' },
        initWindow: 4096,
      },
    })
    expect(hostSent.length).toBe(sentBeforeMalformed)
    expect(hostLogs).toContain(
      'warn: Ignored malformed data lane message from device dev-compat-1 (type=lane.future reason=unknown_type)',
    )
    expect(hostLogs).toContain(
      'warn: Ignored malformed data lane message from device dev-compat-1 (type=lane.open target=core service=future-transfer reason=unsupported_core_service)',
    )

    // 3) 含路径字符的异常 service 在日志与 ACK 中均严格脱敏
    hostLane.receive({
      kind: 'json',
      value: {
        type: 'lane.open',
        stream: 3,
        target: { kind: 'core', service: '/Users/alice/secret.key' },
        initWindow: 4096,
      },
    })
    expect(hostSent.at(-1)).toEqual({
      kind: 'json',
      value: {
        type: 'lane.ack',
        stream: 3,
        ok: false,
        error: {
          code: 'unsupported',
          message: 'Unsupported data lane service. Please update Kettu on both client and host.',
        },
      },
    })
    expect(hostLogs).toContain(
      'warn: Rejected unsupported data lane message from device dev-compat-1 (type=lane.open target=core service=<redacted> reason=unsupported_core_service ack=unsupported)',
    )
    expect(hostLogs.join('\n')).not.toContain('/Users/alice')
    expect(hostLogs.join('\n')).not.toContain('secret.key')

    // 4) ClientDataLane 收到畸形消息同样脱敏记日志且不乱发 ACK
    const clientSentBefore = clientSent.length
    deliverToClient({ type: '/Users/alice/bad\nline', stream: 2 })
    expect(clientSent.length).toBe(clientSentBefore)
    expect(clientLogs).toEqual([
      'warn: Ignored malformed data lane message from host host-compat-1 (type=<redacted> reason=unknown_type)',
    ])
  })
})

describe('Data Lane per-session byte baselines and periodic traffic notifications', () => {
  it('excludes settled Data Lane bytes from prior sessions and emits periodic live traffic updates', async () => {
    const env = await setupPair({ dataLaneIdleMs: 120 })
    env.router.registerCore('sync', (req) => {
      const s = req.accept()
      s.onData((chunk) => {
        s.consume(chunk.byteLength)
        void s.write(chunk)
      })
      s.onEnd(() => void s.end())
    })

    // Start client so a Control Lane session opens alongside the Data Lane.
    env.client.start()
    await vi.waitFor(() => {
      expect(env.client.list()[0]?.connection.state).toBe('online')
      expect(env.server.sessionReports()).toHaveLength(1)
    })

    // Stream payload while keeping the stream open to verify live 1s traffic notification fires!
    const stream1 = await env.client.openDataStream(env.knownHost.id, {
      kind: 'core',
      service: 'sync',
    })
    // Allow lane-open and stream-open notifications (250ms coalesce) to settle before sending bytes.
    await new Promise((resolve) => setTimeout(resolve, 350))
    const serverChangedBefore = env.getServerChanged()
    const clientChangedBefore = env.getClientChanged()

    const payload = new Uint8Array(2048).fill(0x5a)
    let echoed = 0
    stream1.onData((chunk) => {
      stream1.consume(chunk.byteLength)
      echoed += chunk.byteLength
    })
    await stream1.write(payload)
    await vi.waitFor(() => expect(echoed).toBe(payload.byteLength))

    // Without closing the stream, both server and client fire their coalesced traffic-changed
    // callbacks within the ~1s bound and report live Data Lane bytes.
    await vi.waitFor(
      () => {
        expect(env.getServerChanged()).toBeGreaterThan(serverChangedBefore)
        expect(env.getClientChanged()).toBeGreaterThan(clientChangedBefore)
        const hostReport = env.server.sessionReports()[0]!
        const clientConn = env.client.list()[0]!.connection
        expect(hostReport.dataBytesIn ?? 0).toBeGreaterThanOrEqual(payload.byteLength)
        expect(hostReport.dataBytesOut ?? 0).toBeGreaterThanOrEqual(payload.byteLength)
        if (clientConn.state === 'online') {
          expect(clientConn.dataBytesIn ?? 0).toBeGreaterThanOrEqual(payload.byteLength)
          expect(clientConn.dataBytesOut ?? 0).toBeGreaterThanOrEqual(payload.byteLength)
        }
      },
      { timeout: 2_500 },
    )

    // Opening a concurrent second DeviceSession for the same paired device must capture its own
    // baseline without overwriting session 1's baseline!
    const firstSince = env.server.sessionReports()[0]!.since
    await new Promise((resolve) => setTimeout(resolve, 10))
    const [secondDev, secondHost] = memoryTransports()
    env.server.accept(secondHost, 'direct')
    const secondCtrl = await connectDevice({
      transport: secondDev,
      hostKey: env.hostKey.publicKey,
      key: env.deviceKey,
      hello: { protocol: { min: 1, max: PROTOCOL_VERSION } },
    })
    await secondCtrl.first
    await vi.waitFor(() => {
      const newest = env.server.sessionReports()[0]!
      expect(newest.since).toBeGreaterThan(firstSince)
      expect(newest.dataBytesIn).toBeUndefined()
    })
    secondCtrl.close()
    await vi.waitFor(() => {
      const restored = env.server.sessionReports()[0]!
      expect(restored.since).toBe(firstSince)
      expect(restored.dataBytesIn ?? 0).toBeGreaterThanOrEqual(payload.byteLength)
    })

    // Close stream1 and let the Data Lane settle via idle timeout so bytes move into settledBytes.
    await stream1.end()
    await stream1.done
    await vi.waitFor(() => {
      expect(env.server.dataLaneCount(env.paired.id)).toBe(0)
      expect(env.client.dataLaneCount(env.knownHost.id)).toBe(0)
    })

    // Restart the Control Lane session cleanly (simulating a brand-new session after disconnect):
    // prior settled Data Lane bytes must NOT bleed into the new session's report!
    await env.client.stop()
    await vi.waitFor(() => expect(env.server.sessionReports()).toHaveLength(0))
    env.client.start()
    await vi.waitFor(() => {
      expect(env.client.list()[0]?.connection.state).toBe('online')
      expect(env.server.sessionReports()).toHaveLength(1)
    })

    const freshHostReport = env.server.sessionReports()[0]!
    const freshClientConn = env.client.list()[0]!.connection
    expect(freshHostReport.dataBytesIn).toBeUndefined()
    expect(freshHostReport.dataBytesOut).toBeUndefined()
    if (freshClientConn.state === 'online') {
      expect(freshClientConn.dataBytesIn).toBeUndefined()
      expect(freshClientConn.dataBytesOut).toBeUndefined()
    }
  })
})
