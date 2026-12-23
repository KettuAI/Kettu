// Tier 2 插件远程数据原语端到端桥接测试（基于真实 Noise_IK + StreamMux + DataLaneRouter）：
// 覆盖 hosts.list 脱敏、forward.{listPorts,open,close,list}（含未开隧道 forbidden、真实 TCP 转发、
// 跨插件关闭隔离、一键断开全部、插件禁用/失权自动清理残留隧道）、inbox.{status,send}（含目录/缺失拒绝、
// 真实流式落盘 + SHA-256 校验、对端拒绝映射为 rejected）与 stream.send / remote.message 按 pluginId 严格隔离。

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PLUGIN_REMOTE_INBOX_MAX_BYTES,
  type PluginRemoteCall,
  type PluginRemoteForwardTunnel,
  type PluginRemoteHostSummary,
  type PluginRemoteInboxSendResult,
  type PluginRemoteInboxStatus,
  type PluginRemotePortSummary,
} from '@shared/plugin-remote'
import type { Tier2MessageChannel } from '@shared/plugin-stream-bus'
import { PortRequestError } from '@shared/port-rpc'
import { deviceId } from '@shared/remote/device'
import { generateKeyPair } from '@shared/remote/noise'
import type { MuxStream } from '@shared/remote/stream-mux'
import { DEFAULT_REMOTE_INBOX_SETTINGS, type RemoteInboxSettings } from '@shared/settings'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DataLaneRouter } from './data-lane'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { HostInboxService } from './inbox'
import { PairingCodes } from './pairing'
import {
  PluginRemoteBridge,
  type PluginRemoteInboundMessage,
  type PluginRemoteKnownHostRecord,
} from './plugin-remote'
import {
  attachPluginStreamBus,
  createPluginStreamBus,
  type PluginStreamBus,
} from './plugin-stream-bus'
import { RemoteServer } from './server'
import { memoryPorts, memoryTransports } from './testing/memory'
import { UserForwardsService } from './user-forwards'

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

/** 启动一个本地回环 TCP Echo 服务器，用于验证真实受控端口隧道端到端数据流通。 */
async function startLoopbackEchoServer(): Promise<{ port: number; close(): Promise<void> }> {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address() as net.AddressInfo
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

/** 连接指定回环端口，发送载荷并读取对端回显。 */
async function tcpRoundTrip(port: number, payload: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('TCP round trip timed out'))
    }, 10_000)
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.once('connect', () => {
      socket.write(payload)
    })
    socket.once('data', (chunk) => {
      clearTimeout(timer)
      socket.end()
      resolve(chunk.toString('utf8'))
    })
  })
}

async function setupRemotePair(options?: {
  allowUserForwards?: () => boolean
  probedPorts?: Array<{ host: '127.0.0.1'; port: number; process?: string }>
  inboxConfig?: () => RemoteInboxSettings
  confirmInbox?: () => Promise<boolean>
  checkDiskFreeBytes?: (dirPath: string) => Promise<number>
  inboxSendTimeoutMs?: number
  streamSendCloseWaitMs?: number
  deviceKind?: string
  deviceName?: string
  devicePlatform?: string
  deviceAccount?: string | null
  hostKnownHosts?: () => readonly PluginRemoteKnownHostRecord[]
  hostExternalPermissions?: import('./plugin-stream-bus').PluginPermissionChecker
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-plugin-remote-'))
  const logs: string[] = []
  const log = (level: string, message: string) => logs.push(`${level}: ${message}`)

  const hostDir = path.join(dir, 'host')
  const clientDir = path.join(dir, 'client')
  const hostInboxDir = path.join(dir, 'host-inbox')
  const clientInboxDir = path.join(dir, 'client-inbox')

  const [devices, activity, hosts] = await Promise.all([
    DeviceStore.load(hostDir, log),
    ActivityLog.load(hostDir, log),
    HostStore.load(clientDir, log),
  ])
  const hostKey = await generateKeyPair()
  const hostId = await deviceId(hostKey.publicKey)
  const deviceKey = await generateKeyPair()
  const pairedDevice = (await devices.add({
    publicKey: base64(deviceKey.publicKey),
    name: options?.deviceName ?? 'DevMac',
    kind: options?.deviceKind ?? 'desktop',
    platform: options?.devicePlatform ?? 'macOS',
    model: 'MacBook Pro',
    ...(options?.deviceAccount !== undefined ? { account: options.deviceAccount } : {}),
  }))!

  const pairing = new PairingCodes({
    hostKey: hostKey.publicKey,
    addresses: () => [{ host: '127.0.0.1', port: 47821 }],
    send: () => {},
  })

  const hostRouter = new DataLaneRouter()
  let allowForwards = options?.allowUserForwards ? options.allowUserForwards() : false
  const userForwards = new UserForwardsService({
    allowUserForwards: () =>
      options?.allowUserForwards ? options.allowUserForwards() : allowForwards,
    probeListeningPorts: async () => options?.probedPorts ?? [],
    log,
  })
  userForwards.register(hostRouter)

  let hostInboxSettings: RemoteInboxSettings = {
    ...DEFAULT_REMOTE_INBOX_SETTINGS,
    dir: hostInboxDir,
  }
  const hostInbox = new HostInboxService({
    getConfig: () => (options?.inboxConfig ? options.inboxConfig() : hostInboxSettings),
    ...(options?.confirmInbox ? { requestConfirmation: options.confirmInbox } : {}),
    ...(options?.checkDiskFreeBytes ? { checkDiskFreeBytes: options.checkDiskFreeBytes } : {}),
    log,
  })
  hostInbox.register(hostRouter)

  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity,
    pairing,
    host: { name: 'BuildBox', platform: process.platform, version: '1.0.0-test' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    dataLaneRouter: hostRouter,
    changed: () => {},
    log,
  })

  const knownHost = (await hosts.add({
    publicKey: base64(hostKey.publicKey),
    name: 'BuildBox',
    displayName: 'BuildBox Alias',
    platform: process.platform,
    version: '1.0.0-test',
    addresses: [{ host: '127.0.0.1', port: 47821 }],
    deviceName: 'DevMac',
  }))!

  const client = new HostClient({
    key: deviceKey,
    hosts,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
    name: () => 'DevMac',
    account: () => null,
    changed: () => {},
    pairing: () => {},
    log,
    networkCheckMs: null,
    connect: async () => {
      const [deviceSide, hostSide] = memoryTransports()
      server.accept(hostSide, 'direct')
      return deviceSide
    },
  })

  const hostMessages: PluginRemoteInboundMessage[] = []
  const hostBridge = new PluginRemoteBridge({
    openDataStream: () => {
      throw new Error('Host side does not open outbound streams in this test')
    },
    ...(options?.hostExternalPermissions
      ? { externalPermissions: options.hostExternalPermissions }
      : {}),
    getOwnHostIdentity: () => ({ hostId, keyPair: hostKey }),
    ...(options?.hostKnownHosts ? { listKnownHosts: options.hostKnownHosts } : {}),
    onRemoteMessage: (msg) => hostMessages.push(msg),
    log,
  })
  const hostBus = attachPluginStreamBus(hostRouter, {
    openDataStream: () => {
      throw new Error('Host side does not open outbound streams in this test')
    },
    permissions: hostBridge.permissions,
    socketDir: path.join(dir, 's-h'),
    log,
  })
  hostBridge.attachBus(hostBus)

  const clientInboxSettings: RemoteInboxSettings = {
    ...DEFAULT_REMOTE_INBOX_SETTINGS,
    dir: clientInboxDir,
    requireConfirm: true,
  }
  const forwardsChangedCount = { count: 0 }
  const clientBridge = new PluginRemoteBridge({
    openDataStream: (hostId, target, meta, opts) =>
      client.openDataStream(hostId, target, meta, opts),
    getInboxSnapshot: () => ({
      resolvedDir: clientInboxDir,
      config: clientInboxSettings,
      recent: [
        {
          transferId: 'tx-1',
          filename: 'report.pdf',
          savedPath: path.join(clientInboxDir, 'report.pdf'),
          sizeBytes: 1024,
          deviceId: pairedDevice.id,
          deviceName: 'DevMac',
          receivedAt: 1_700_000_000_000,
          sha256Verified: true,
        },
      ],
    }),
    viaOfHost: () => 'direct',
    onForwardsChanged: () => {
      forwardsChangedCount.count += 1
    },
    ...(options?.inboxSendTimeoutMs !== undefined
      ? { inboxSendTimeoutMs: options.inboxSendTimeoutMs }
      : {}),
    ...(options?.streamSendCloseWaitMs !== undefined
      ? { streamSendCloseWaitMs: options.streamSendCloseWaitMs }
      : {}),
    log,
  })
  const clientBus = createPluginStreamBus({
    openDataStream: (hostId, target, meta, opts) =>
      client.openDataStream(hostId, target, meta, opts),
    permissions: clientBridge.permissions,
    listPairedHosts: () => [
      {
        id: knownHost.id,
        name: knownHost.name,
        displayName: knownHost.displayName,
        platform: knownHost.platform,
        online: true,
      },
      {
        id: 'removed-host',
        name: 'Removed',
        platform: 'linux',
        online: false,
        removed: true,
      },
    ],
    socketDir: path.join(dir, 's-c'),
    log,
  })
  clientBridge.attachBus(clientBus)

  cleanups.push(async () => {
    clientBridge.dispose()
    hostBridge.dispose()
    userForwards.closeAll()
    await clientBus.dispose()
    await hostBus.dispose()
    await client.stop()
    await server.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })

  return {
    dir,
    logs,
    knownHost,
    pairedDevice,
    hostInboxDir,
    hostBridge,
    hostBus,
    clientBridge,
    clientBus,
    client,
    hostMessages,
    forwardsChangedCount,
    setAllowForwards: (next: boolean) => {
      allowForwards = next
    },
    setHostInboxSettings: (patch: Partial<RemoteInboxSettings>) => {
      hostInboxSettings = { ...hostInboxSettings, ...patch }
    },
  }
}

/** Builds two bidirectionally paired computers, each with separate host & device X25519 keys. */
async function setupBidirectionalPair(options?: {
  extraHostsOnB?: Array<{ name: string; platform?: 'darwin' | 'linux' | 'win32'; account?: string }>
  sameNameOnBoth?: boolean
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-plugin-remote-bidir-'))
  const logs: string[] = []
  const log = (level: string, message: string) => logs.push(`${level}: ${message}`)

  const dirA = path.join(dir, 'peer-a')
  const dirB = path.join(dir, 'peer-b')

  const [devicesA, activityA, hostsA, devicesB, activityB, hostsB] = await Promise.all([
    DeviceStore.load(dirA, log),
    ActivityLog.load(dirA, log),
    HostStore.load(dirA, log),
    DeviceStore.load(dirB, log),
    ActivityLog.load(dirB, log),
    HostStore.load(dirB, log),
  ])

  const [hostKeyA, deviceKeyA, hostKeyB, deviceKeyB] = await Promise.all([
    generateKeyPair(),
    generateKeyPair(),
    generateKeyPair(),
    generateKeyPair(),
  ])
  const [hostIdA, deviceIdA, hostIdB, deviceIdB] = await Promise.all([
    deviceId(hostKeyA.publicKey),
    deviceId(deviceKeyA.publicKey),
    deviceId(hostKeyB.publicKey),
    deviceId(deviceKeyB.publicKey),
  ])

  // Distinct names/aliases can differ between device and host records in real pairings.
  const deviceAOnB = (await devicesB.add({
    publicKey: base64(deviceKeyA.publicKey),
    name: options?.sameNameOnBoth ? 'MacBook Pro' : 'Renamed MacBook Device',
    kind: 'desktop',
    platform: 'macOS 27.2.1',
    model: 'MacBook Pro',
    account: 'acc_same',
  }))!
  const deviceBOnA = (await devicesA.add({
    publicKey: base64(deviceKeyB.publicKey),
    name: 'Mac mini Device',
    kind: 'desktop',
    platform: 'macOS 27.2.1',
    model: 'Mac mini',
    account: 'acc_same',
  }))!

  const knownHostBOnA = (await hostsA.add({
    publicKey: base64(hostKeyB.publicKey),
    name: 'Mac mini',
    platform: 'darwin',
    version: '1.0.0-test',
    addresses: [{ host: '127.0.0.1', port: 47822 }],
    deviceName: 'MacBook',
    account: 'acc_same',
  }))!
  const knownHostAOnB = (await hostsB.add({
    publicKey: base64(hostKeyA.publicKey),
    name: options?.sameNameOnBoth ? 'MacBook Pro' : 'MacBook Host',
    platform: 'darwin',
    version: '1.0.0-test',
    addresses: [{ host: '127.0.0.1', port: 47821 }],
    deviceName: 'Mac mini',
    account: 'acc_same',
  }))!

  for (const extra of options?.extraHostsOnB ?? []) {
    const extraKey = await generateKeyPair()
    await hostsB.add({
      publicKey: base64(extraKey.publicKey),
      name: extra.name,
      platform: extra.platform ?? 'darwin',
      version: '1.0.0-test',
      addresses: [{ host: '127.0.0.1', port: 47829 }],
      deviceName: 'Mac mini',
      ...(extra.account !== undefined ? { account: extra.account } : { account: 'acc_same' }),
    })
  }

  const routerA = new DataLaneRouter()
  const routerB = new DataLaneRouter()
  const serverA = new RemoteServer({
    staticKey: hostKeyA,
    devices: devicesA,
    activity: activityA,
    pairing: new PairingCodes({
      hostKey: hostKeyA.publicKey,
      addresses: () => [{ host: '127.0.0.1', port: 47821 }],
      send: () => {},
    }),
    host: { name: 'MacBook Host', platform: 'darwin', version: '1.0.0-test' },
    uploads: path.join(dirA, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    dataLaneRouter: routerA,
    changed: () => {},
    log,
  })
  const serverB = new RemoteServer({
    staticKey: hostKeyB,
    devices: devicesB,
    activity: activityB,
    pairing: new PairingCodes({
      hostKey: hostKeyB.publicKey,
      addresses: () => [{ host: '127.0.0.1', port: 47822 }],
      send: () => {},
    }),
    host: { name: 'Mac mini', platform: 'darwin', version: '1.0.0-test' },
    uploads: path.join(dirB, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    dataLaneRouter: routerB,
    changed: () => {},
    log,
  })

  const clientA = new HostClient({
    key: deviceKeyA,
    hosts: hostsA,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS 27.2.1' },
    name: () => 'MacBook',
    account: () => 'acc_same',
    changed: () => {},
    pairing: () => {},
    log,
    networkCheckMs: null,
    connect: async () => {
      const [deviceSide, hostSide] = memoryTransports()
      serverB.accept(hostSide, 'direct')
      return deviceSide
    },
  })
  const clientB = new HostClient({
    key: deviceKeyB,
    hosts: hostsB,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS 27.2.1' },
    name: () => 'Mac mini',
    account: () => 'acc_same',
    changed: () => {},
    pairing: () => {},
    log,
    networkCheckMs: null,
    connect: async () => {
      const [deviceSide, hostSide] = memoryTransports()
      serverA.accept(hostSide, 'direct')
      return deviceSide
    },
  })

  const messagesA: PluginRemoteInboundMessage[] = []
  const messagesB: PluginRemoteInboundMessage[] = []

  const bridgeA = new PluginRemoteBridge({
    openDataStream: (targetHostId, target, meta, opts) =>
      clientA.openDataStream(targetHostId, target, meta, opts),
    getOwnHostIdentity: () => ({ hostId: hostIdA, keyPair: hostKeyA }),
    getOwnDeviceId: () => deviceIdA,
    listKnownHosts: () => clientA.list(),
    onRemoteMessage: (msg) => messagesA.push(msg),
    log,
  })
  const busA = attachPluginStreamBus(routerA, {
    openDataStream: (targetHostId, target, meta, opts) =>
      clientA.openDataStream(targetHostId, target, meta, opts),
    permissions: bridgeA.permissions,
    listPairedHosts: () => clientA.list(),
    socketDir: path.join(dir, 's-a'),
    log,
  })
  bridgeA.attachBus(busA)

  const bridgeB = new PluginRemoteBridge({
    openDataStream: (targetHostId, target, meta, opts) =>
      clientB.openDataStream(targetHostId, target, meta, opts),
    getOwnHostIdentity: () => ({ hostId: hostIdB, keyPair: hostKeyB }),
    getOwnDeviceId: () => deviceIdB,
    listKnownHosts: () => clientB.list(),
    onRemoteMessage: (msg) => messagesB.push(msg),
    log,
  })
  const busB = attachPluginStreamBus(routerB, {
    openDataStream: (targetHostId, target, meta, opts) =>
      clientB.openDataStream(targetHostId, target, meta, opts),
    permissions: bridgeB.permissions,
    listPairedHosts: () => clientB.list(),
    socketDir: path.join(dir, 's-b'),
    log,
  })
  bridgeB.attachBus(busB)

  cleanups.push(async () => {
    bridgeA.dispose()
    bridgeB.dispose()
    await busA.dispose()
    await busB.dispose()
    await clientA.stop()
    await clientB.stop()
    await serverA.stop('stopping')
    await serverB.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })

  return {
    hostIdA,
    deviceIdA,
    hostIdB,
    deviceIdB,
    deviceAOnB,
    deviceBOnA,
    knownHostAOnB,
    knownHostBOnA,
    bridgeA,
    bridgeB,
    busA,
    busB,
    messagesA,
    messagesB,
    hostsB,
    logs,
  }
}

describe('PluginRemoteBridge 端到端桥接与隔离', () => {
  it('remote.hosts.list 返回脱敏最小摘要，不暴露地址/公钥且过滤已移除主机', async () => {
    const env = await setupRemotePair()
    env.clientBridge.updatePermissions({ 'p-hosts': ['remote.hosts'] })

    const answer = await env.clientBridge.handleCall('p-hosts', { kind: 'hosts.list' })
    expect(answer.ok).toBe(true)
    const hosts = (answer as { ok: true; result: PluginRemoteHostSummary[] }).result
    expect(hosts).toEqual([
      {
        id: env.knownHost.id,
        name: 'BuildBox Alias',
        platform: process.platform,
        online: true,
      },
    ])
    expect(Object.keys(hosts[0]!).sort()).toEqual(['id', 'name', 'online', 'platform'])
  })

  it('端口隧道：目标关闭时拒绝 forbidden；开启后支持端口发现、真实转发、跨插件隔离、一键断开与禁用清理', async () => {
    const echo = await startLoopbackEchoServer()
    cleanups.push(() => echo.close())

    const env = await setupRemotePair({
      probedPorts: [{ host: '127.0.0.1', port: echo.port, process: 'node' }],
    })
    env.clientBridge.updatePermissions(
      {
        'plugin-a': ['remote.forward'],
        'plugin-b': ['remote.forward'],
      },
      { 'plugin-a': 'Tunnel Plugin A', 'plugin-b': 'Tunnel Plugin B' },
    )

    // 1. 目标主机未开启端口隧道 -> 必须返回 forbidden 且不残留活跃隧道
    const denied = await env.clientBridge.handleCall('plugin-a', {
      kind: 'forward.open',
      hostId: env.knownHost.id,
      remotePort: echo.port,
    })
    expect(denied.ok).toBe(false)
    expect((denied as { ok: false; code: string }).code).toBe('forbidden')
    expect(env.clientBridge.listActiveTunnels()).toEqual([])

    // 2. 目标主机开启端口隧道 -> 端口发现 + 建立真实本地回环隧道并验证 TCP 转发
    env.setAllowForwards(true)
    const portsAns = await env.clientBridge.handleCall('plugin-a', {
      kind: 'forward.listPorts',
      hostId: env.knownHost.id,
    })
    expect(portsAns.ok).toBe(true)
    expect((portsAns as { ok: true; result: PluginRemotePortSummary[] }).result).toEqual([
      { port: echo.port, processName: 'node', protocol: 'tcp' },
    ])

    const opened = await env.clientBridge.handleCall('plugin-a', {
      kind: 'forward.open',
      hostId: env.knownHost.id,
      remotePort: echo.port,
    })
    expect(opened.ok).toBe(true)
    const tunnelA = (opened as { ok: true; result: PluginRemoteForwardTunnel }).result
    expect(tunnelA.localHost).toBe('127.0.0.1')
    expect(tunnelA.remotePort).toBe(echo.port)
    expect(await tcpRoundTrip(tunnelA.localPort, 'hello-tunnel')).toBe('echo:hello-tunnel')

    // 3. 活跃隧道列表包含归属插件展示项（供设置页可见与一键断开）
    const activeForUi = env.clientBridge.listActiveTunnels()
    expect(activeForUi).toHaveLength(1)
    expect(activeForUi[0]).toMatchObject({
      id: tunnelA.id,
      deviceId: 'plugin:plugin-a',
      deviceName: 'Tunnel Plugin A',
      port: tunnelA.localPort,
    })

    // 4. 跨插件隔离：plugin-b 既看不到 plugin-a 的隧道，也不能关闭它
    const listB = await env.clientBridge.handleCall('plugin-b', { kind: 'forward.list' })
    expect(listB).toEqual({ ok: true, result: [] })
    const closeByB = await env.clientBridge.handleCall('plugin-b', {
      kind: 'forward.close',
      tunnelId: tunnelA.id,
    })
    expect(closeByB.ok).toBe(false)
    expect((closeByB as { ok: false; code: string }).code).toBe('forbidden')

    // plugin-a 仍能看到自己的隧道
    const listA = await env.clientBridge.handleCall('plugin-a', { kind: 'forward.list' })
    expect((listA as { ok: true; result: PluginRemoteForwardTunnel[] }).result).toHaveLength(1)

    // 5. 插件被禁用/失去 remote.forward 权限时，自动关闭全部残留隧道
    env.clientBridge.updatePermissions({ 'plugin-b': ['remote.forward'] })
    expect(env.clientBridge.listActiveTunnels()).toEqual([])
    await expect(tcpRoundTrip(tunnelA.localPort, 'after-disable')).rejects.toThrow()

    // 6. 重新授权后打开两条隧道并验证一键「断开全部」生效
    env.clientBridge.updatePermissions({
      'plugin-a': ['remote.forward'],
      'plugin-b': ['remote.forward'],
    })
    const t1 = await env.clientBridge.handleCall('plugin-a', {
      kind: 'forward.open',
      hostId: env.knownHost.id,
      remotePort: echo.port,
    })
    const t2 = await env.clientBridge.handleCall('plugin-b', {
      kind: 'forward.open',
      hostId: env.knownHost.id,
      remotePort: echo.port,
    })
    expect(t1.ok && t2.ok).toBe(true)
    expect(env.clientBridge.listActiveTunnels()).toHaveLength(2)
    expect(env.clientBridge.closeAllTunnels('Closed by host owner')).toBe(2)
    expect(env.clientBridge.listActiveTunnels()).toEqual([])
  })

  it('文件收件箱：status 返回脱敏摘要；send 仅接受有界授权字节流并拒绝原始路径与越界载荷', async () => {
    let confirmDecision = true
    const env = await setupRemotePair({
      confirmInbox: async () => confirmDecision,
    })
    env.clientBridge.updatePermissions({ 'p-drop': ['remote.stream'] })

    // 1. status 返回脱敏路径与最近接收记录（绝不暴露 savedPath）
    const statusAns = await env.clientBridge.handleCall('p-drop', { kind: 'inbox.status' })
    expect(statusAns.ok).toBe(true)
    const status = (statusAns as { ok: true; result: PluginRemoteInboxStatus }).result
    expect(status.requireConfirm).toBe(true)
    expect(status.recent).toHaveLength(1)
    expect(status.recent[0]).not.toHaveProperty('savedPath')
    expect(status.recent[0]?.fileName).toBe('report.pdf')

    // 2. 纵深防御：即使 IPC 消息伪造携带真实可读的本地 filePath，也必须直接拒绝且不泄露任何元数据
    const secretFile = path.join(env.dir, 'host-secret.txt')
    await writeFile(secretFile, 'SUPER-SECRET-HOST-TOKEN')
    const rawPathAns = await env.clientBridge.handleCall('p-drop', {
      kind: 'inbox.send',
      hostId: env.knownHost.id,
      filePath: secretFile,
      fileName: 'leak.txt',
    } as unknown as PluginRemoteCall)
    expect(rawPathAns).toMatchObject({ ok: false, code: 'invalid_params' })
    expect(JSON.stringify(rawPathAns)).not.toContain('SUPER-SECRET')

    const mixedPathAns = await env.clientBridge.handleCall('p-drop', {
      kind: 'inbox.send',
      hostId: env.knownHost.id,
      filePath: secretFile,
      fileName: 'leak.txt',
      dataBase64: Buffer.from('ok').toString('base64'),
    } as unknown as PluginRemoteCall)
    expect(mixedPathAns).toMatchObject({ ok: false, code: 'invalid_params' })

    // 3. 拒绝危险文件名、空载荷、非法 base64 与超出 10 MiB 上限的载荷
    const unsafeNameAns = await env.clientBridge.handleCall('p-drop', {
      kind: 'inbox.send',
      hostId: env.knownHost.id,
      fileName: '../escape.txt',
      dataBase64: Buffer.from('x').toString('base64'),
    })
    expect(unsafeNameAns).toMatchObject({ ok: false, code: 'invalid_params' })

    const emptyDataAns = await env.clientBridge.handleCall('p-drop', {
      kind: 'inbox.send',
      hostId: env.knownHost.id,
      fileName: 'empty.bin',
      dataBase64: '',
    })
    expect(emptyDataAns).toMatchObject({ ok: false, code: 'invalid_params' })

    const badBase64Ans = await env.clientBridge.handleCall('p-drop', {
      kind: 'inbox.send',
      hostId: env.knownHost.id,
      fileName: 'bad.bin',
      dataBase64: 'not*valid*base64',
    })
    expect(badBase64Ans).toMatchObject({ ok: false, code: 'invalid_params' })

    const oversizedBase64 = Buffer.alloc(PLUGIN_REMOTE_INBOX_MAX_BYTES + 1, 0x41).toString('base64')
    const oversizedAns = await env.clientBridge.handleCall('p-drop', {
      kind: 'inbox.send',
      hostId: env.knownHost.id,
      fileName: 'too-big.bin',
      dataBase64: oversizedBase64,
    })
    expect(oversizedAns).toMatchObject({ ok: false, code: 'invalid_params' })
    expect(env.clientBridge.activeInboxTransferCount()).toBe(0)

    // 4. 经 JSON 序列化往返（模拟 daemon child_process IPC）发送授权字节流，落盘并校验 SHA-256
    const payload = Buffer.from('Kettu Tier2 streaming inbox payload '.repeat(500), 'utf8')
    const expectedSha = createHash('sha256').update(payload).digest('hex')
    const ipcCall = JSON.parse(
      JSON.stringify({
        kind: 'inbox.send',
        hostId: env.knownHost.id,
        fileName: 'delivered.bin',
        dataBase64: payload.toString('base64'),
      } satisfies PluginRemoteCall),
    ) as PluginRemoteCall

    const sentAns = await env.clientBridge.handleCall('p-drop', ipcCall)
    expect(sentAns.ok).toBe(true)
    const sent = (sentAns as { ok: true; result: PluginRemoteInboxSendResult }).result
    expect(sent).toMatchObject({
      fileName: 'delivered.bin',
      sizeBytes: payload.byteLength,
      sha256: expectedSha,
      status: 'completed',
    })
    const diskBytes = await readFile(path.join(env.hostInboxDir, 'delivered.bin'))
    expect(diskBytes.equals(payload)).toBe(true)
    expect(env.clientBridge.activeInboxTransferCount()).toBe(0)

    // 5. 目标开启接收前确认并拒绝时，返回 status: 'rejected' 并清理活跃传输跟踪
    env.setHostInboxSettings({ requireConfirm: true })
    confirmDecision = false
    const rejectedAns = await env.clientBridge.handleCall('p-drop', {
      kind: 'inbox.send',
      hostId: env.knownHost.id,
      fileName: 'declined.bin',
      dataBase64: payload.toString('base64'),
    })
    expect(rejectedAns.ok).toBe(true)
    expect((rejectedAns as { ok: true; result: PluginRemoteInboxSendResult }).result).toMatchObject(
      {
        fileName: 'declined.bin',
        sizeBytes: payload.byteLength,
        sha256: expectedSha,
        status: 'rejected',
      },
    )
    expect(env.clientBridge.activeInboxTransferCount()).toBe(0)
  })

  it('cleans up host-managed inbox transfers on failure, timeout, and plugin disable/cancellation', async () => {
    // 1. Failure (disk_full): returns error code and releases active transfer tracking.
    const failEnv = await setupRemotePair({
      checkDiskFreeBytes: async () => 10,
    })
    failEnv.setHostInboxSettings({ minFreeBytes: 1024 })
    failEnv.clientBridge.updatePermissions({ 'p-fail': ['remote.stream'] })

    const diskFullAns = await failEnv.clientBridge.handleCall('p-fail', {
      kind: 'inbox.send',
      hostId: failEnv.knownHost.id,
      fileName: 'blocked.bin',
      dataBase64: Buffer.from('payload').toString('base64'),
    })
    expect(diskFullAns).toMatchObject({ ok: false, code: 'disk_full' })
    expect(failEnv.clientBridge.activeInboxTransferCount()).toBe(0)

    // 2. Timeout: aborts stalled transfer and releases active transfer tracking.
    const stalledConfirm: { resolve?: (allow: boolean) => void } = {}
    const timeoutEnv = await setupRemotePair({
      inboxSendTimeoutMs: 40,
      confirmInbox: () =>
        new Promise<boolean>((resolve) => {
          stalledConfirm.resolve = resolve
        }),
    })
    timeoutEnv.setHostInboxSettings({ requireConfirm: true })
    timeoutEnv.clientBridge.updatePermissions({ 'p-slow': ['remote.stream'] })

    const timeoutAns = await timeoutEnv.clientBridge.handleCall('p-slow', {
      kind: 'inbox.send',
      hostId: timeoutEnv.knownHost.id,
      fileName: 'stalled.bin',
      dataBase64: Buffer.from('slow-bytes').toString('base64'),
    })
    expect(timeoutAns).toMatchObject({ ok: false, code: 'timeout' })
    expect(timeoutEnv.clientBridge.activeInboxTransferCount()).toBe(0)
    stalledConfirm.resolve?.(false)

    // 3. Plugin disabled / loses remote.stream mid-transfer: immediately aborts and cleans up.
    const confirmStartedRef: { resolve?: () => void } = {}
    const confirmStarted = new Promise<void>((resolve) => {
      confirmStartedRef.resolve = resolve
    })
    const cancelConfirm: { resolve?: (allow: boolean) => void } = {}
    const cancelEnv = await setupRemotePair({
      inboxSendTimeoutMs: 10_000,
      confirmInbox: () => {
        confirmStartedRef.resolve?.()
        return new Promise<boolean>((resolve) => {
          cancelConfirm.resolve = resolve
        })
      },
    })
    cancelEnv.setHostInboxSettings({ requireConfirm: true })
    cancelEnv.clientBridge.updatePermissions({ 'p-cancel': ['remote.stream'] })

    const pendingCall = cancelEnv.clientBridge.handleCall('p-cancel', {
      kind: 'inbox.send',
      hostId: cancelEnv.knownHost.id,
      fileName: 'aborted.bin',
      dataBase64: Buffer.from('cancel-bytes').toString('base64'),
    })
    await confirmStarted
    expect(cancelEnv.clientBridge.activeInboxTransferCount('p-cancel')).toBe(1)

    cancelEnv.clientBridge.updatePermissions({})
    const cancelAns = await pendingCall
    expect(cancelAns).toMatchObject({ ok: false, code: 'cancelled' })
    expect(cancelEnv.clientBridge.activeInboxTransferCount()).toBe(0)
    cancelConfirm.resolve?.(false)
  })

  it('Tier 2 消息通道：按 pluginId 严格命名空间隔离并准确投递 remote.message', async () => {
    const env = await setupRemotePair()
    env.clientBridge.updatePermissions({
      'plugin-alpha': ['remote.stream'],
      'plugin-beta': ['remote.stream'],
    })
    env.hostBridge.updatePermissions({
      'plugin-alpha': ['remote.stream'],
      'plugin-beta': ['remote.stream'],
    })

    const sendAns = await env.clientBridge.handleCall('plugin-alpha', {
      kind: 'stream.send',
      hostId: env.knownHost.id,
      channel: 'clipboard.sync',
      payload: { text: 'hello from alpha', seq: 42 },
    })
    expect(sendAns).toEqual({ ok: true, result: null })

    // 仅同 ID 插件 plugin-alpha 收到消息，plugin-beta 绝不收到
    expect(env.hostMessages).toEqual([
      {
        pluginId: 'plugin-alpha',
        fromHostId: env.pairedDevice.id,
        channel: 'clipboard.sync',
        payload: { text: 'hello from alpha', seq: 42 },
      },
    ])
  })

  it('resolves remote.message.fromHostId to the receiver host id so replies via stream.send complete', async () => {
    const env = await setupBidirectionalPair({
      sameNameOnBoth: true,
      // Add a second host with the exact same name/platform/account on B to prove
      // cryptographic sender proof disambiguates without guessing by name.
      extraHostsOnB: [{ name: 'MacBook Pro', platform: 'darwin', account: 'acc_same' }],
    })
    expect(env.hostIdA).not.toBe(env.deviceIdA)
    expect(env.hostIdB).not.toBe(env.deviceIdB)

    const perms = { 'remote-hand': ['remote.hosts', 'remote.stream'] }
    env.bridgeA.updatePermissions(perms)
    env.bridgeB.updatePermissions(perms)

    // 1. Peer A sends to Peer B using B's host id.
    const pingAns = await env.bridgeA.handleCall('remote-hand', {
      kind: 'stream.send',
      hostId: env.hostIdB,
      channel: 'hand.ping',
      payload: { seq: 1 },
    })
    expect(pingAns).toEqual({ ok: true, result: null })

    // Peer B must receive A's host id (matching remote.hosts.list on B), NOT A's paired device id.
    expect(env.messagesB).toEqual([
      {
        pluginId: 'remote-hand',
        fromHostId: env.hostIdA,
        channel: 'hand.ping',
        payload: { seq: 1 },
      },
    ])
    expect(env.messagesB[0]!.fromHostId).not.toBe(env.deviceAOnB.id)

    const hostsSeenOnB = await env.bridgeB.handleCall('remote-hand', { kind: 'hosts.list' })
    expect(hostsSeenOnB.ok).toBe(true)
    const listedIdsOnB = (
      hostsSeenOnB as { ok: true; result: PluginRemoteHostSummary[] }
    ).result.map((h) => h.id)
    expect(listedIdsOnB).toContain(env.messagesB[0]!.fromHostId)

    // 2. Peer B answers directly using `event.fromHostId` -> reaches Peer A and resolves B's host id.
    const pongAns = await env.bridgeB.handleCall('remote-hand', {
      kind: 'stream.send',
      hostId: env.messagesB[0]!.fromHostId,
      channel: 'hand.pong',
      payload: { replyTo: 1 },
    })
    expect(pongAns).toEqual({ ok: true, result: null })
    expect(env.messagesA).toEqual([
      {
        pluginId: 'remote-hand',
        fromHostId: env.hostIdB,
        channel: 'hand.pong',
        payload: { replyTo: 1 },
      },
    ])
    expect(env.messagesA[0]!.fromHostId).not.toBe(env.deviceBOnA.id)
  })

  it('rejects spoofed senderHostId claims and applies safe fallback for legacy or unregistered senders', async () => {
    const victimKey = await generateKeyPair()
    const victimHostId = await deviceId(victimKey.publicKey)
    const otherKey = await generateKeyPair()
    const otherHostId = await deviceId(otherKey.publicKey)

    let knownHostsOnReceiver: PluginRemoteKnownHostRecord[] = [
      {
        id: victimHostId,
        publicKey: base64(victimKey.publicKey),
        name: 'DevMac',
        platform: 'darwin',
        account: null,
      },
    ]

    const env = await setupRemotePair({
      deviceKind: 'desktop',
      deviceName: 'DevMac',
      devicePlatform: 'macOS 27.2.1',
      deviceAccount: null,
      hostKnownHosts: () => knownHostsOnReceiver,
    })
    env.clientBridge.updatePermissions({ 'p-id': ['remote.stream'] })
    env.hostBridge.updatePermissions({ 'p-id': ['remote.stream'] })

    // 1. Spoofed senderHostId with invalid proof MUST NOT resolve to victimHostId (falls back to device.id).
    const forgedChannel = await env.clientBus.openMessageChannel(
      'p-id',
      env.knownHost.id,
      'spoof',
      {
        meta: {
          senderHostId: victimHostId,
          senderHostProof: Buffer.alloc(32, 0xaa).toString('base64'),
        },
      },
    )
    await forgedChannel.send({ attempt: 'forged-proof' })
    await forgedChannel.end()
    await forgedChannel.done
    expect(env.hostMessages.at(-1)?.fromHostId).toBe(env.pairedDevice.id)

    // 2. Spoofed senderHostId omitting proof MUST NOT resolve to victimHostId.
    const noProofChannel = await env.clientBus.openMessageChannel(
      'p-id',
      env.knownHost.id,
      'spoof',
      {
        meta: { senderHostId: victimHostId },
      },
    )
    await noProofChannel.send({ attempt: 'missing-proof' })
    await noProofChannel.end()
    await noProofChannel.done
    expect(env.hostMessages.at(-1)?.fromHostId).toBe(env.pairedDevice.id)

    // 3. Legacy sender (no senderHostId/proof in meta) with a unique matching desktop host resolves host id.
    const legacyAns = await env.clientBridge.handleCall('p-id', {
      kind: 'stream.send',
      hostId: env.knownHost.id,
      channel: 'legacy.ok',
      payload: { legacy: true },
    })
    expect(legacyAns).toEqual({ ok: true, result: null })
    expect(env.hostMessages.at(-1)?.fromHostId).toBe(victimHostId)

    // 4. Ambiguous legacy match (two hosts with same name) must fall back safely to paired device id.
    knownHostsOnReceiver = [
      ...knownHostsOnReceiver,
      {
        id: otherHostId,
        publicKey: base64(otherKey.publicKey),
        name: 'DevMac',
        platform: 'darwin',
        account: null,
      },
    ]
    const ambiguousAns = await env.clientBridge.handleCall('p-id', {
      kind: 'stream.send',
      hostId: env.knownHost.id,
      channel: 'legacy.ambiguous',
      payload: { ambiguous: true },
    })
    expect(ambiguousAns).toEqual({ ok: true, result: null })
    expect(env.hostMessages.at(-1)?.fromHostId).toBe(env.pairedDevice.id)

    // 5. Removed or other_account hosts must not be matched.
    knownHostsOnReceiver = [
      {
        id: victimHostId,
        publicKey: base64(victimKey.publicKey),
        name: 'DevMac',
        platform: 'darwin',
        account: null,
        removed: true,
      },
      {
        id: otherHostId,
        publicKey: base64(otherKey.publicKey),
        name: 'DevMac',
        platform: 'darwin',
        account: 'acc_other',
        connection: { state: 'stopped', reason: 'other_account' },
      },
    ]
    const excludedAns = await env.clientBridge.handleCall('p-id', {
      kind: 'stream.send',
      hostId: env.knownHost.id,
      channel: 'legacy.excluded',
      payload: { excluded: true },
    })
    expect(excludedAns).toEqual({ ok: true, result: null })
    expect(env.hostMessages.at(-1)?.fromHostId).toBe(env.pairedDevice.id)

    // 6. Mobile clients (`kind: 'ios'`) never match a host entry by name.
    const iosEnv = await setupRemotePair({
      deviceKind: 'ios',
      deviceName: 'DevMac',
      devicePlatform: 'iOS 26.1',
      hostKnownHosts: () => [
        {
          id: victimHostId,
          publicKey: base64(victimKey.publicKey),
          name: 'DevMac',
          platform: 'darwin',
          account: null,
        },
      ],
    })
    iosEnv.clientBridge.updatePermissions({ 'p-id': ['remote.stream'] })
    iosEnv.hostBridge.updatePermissions({ 'p-id': ['remote.stream'] })
    const iosAns = await iosEnv.clientBridge.handleCall('p-id', {
      kind: 'stream.send',
      hostId: iosEnv.knownHost.id,
      channel: 'mobile.msg',
      payload: { fromPhone: true },
    })
    expect(iosAns).toEqual({ ok: true, result: null })
    expect(iosEnv.hostMessages.at(-1)?.fromHostId).toBe(iosEnv.pairedDevice.id)
  })

  it('propagates receiver rejection and cancellation errors on remote.stream.send instead of resolving null', async () => {
    const env = await setupRemotePair({ streamSendCloseWaitMs: 60 })
    env.clientBridge.updatePermissions({
      'p-disabled': ['remote.stream'],
      'p-no-perm': ['remote.stream'],
      'p-no-handler': ['remote.stream'],
      'p-cancel-err': ['remote.stream'],
      'p-cancel-plain': ['remote.stream'],
      'p-stall': ['remote.stream'],
    })

    // 1. Receiver has plugin disabled -> forbidden
    env.hostBridge.updatePermissions({
      'p-no-perm': ['remote.hosts'],
    })
    const disabledAns = await env.clientBridge.handleCall('p-disabled', {
      kind: 'stream.send',
      hostId: env.knownHost.id,
      channel: 'sync',
      payload: { step: 'disabled' },
    })
    expect(disabledAns).toMatchObject({ ok: false, code: 'forbidden' })

    // 2. Receiver plugin lacks `remote.stream` -> forbidden
    const noPermAns = await env.clientBridge.handleCall('p-no-perm', {
      kind: 'stream.send',
      hostId: env.knownHost.id,
      channel: 'sync',
      payload: { step: 'no-perm' },
    })
    expect(noPermAns).toMatchObject({ ok: false, code: 'forbidden' })

    // 3. Receiver plugin enabled with `remote.stream` but no handler registered -> not_found
    const noHandlerEnv = await setupRemotePair({
      hostExternalPermissions: {
        isEnabled: (id) => id === 'p-no-handler',
        hasPermission: (id, perm) => id === 'p-no-handler' && perm === 'remote.stream',
      },
    })
    noHandlerEnv.clientBridge.updatePermissions({ 'p-no-handler': ['remote.stream'] })
    const noHandlerAns = await noHandlerEnv.clientBridge.handleCall('p-no-handler', {
      kind: 'stream.send',
      hostId: noHandlerEnv.knownHost.id,
      channel: 'unregistered',
      payload: { step: 'no-handler' },
    })
    expect(noHandlerAns).toMatchObject({ ok: false, code: 'not_found' })

    // 4. Receiver accepts stream and then cancels with a PortError (`forbidden`) -> MUST propagate error!
    env.hostBridge.updatePermissions({
      'p-cancel-err': ['remote.stream'],
      'p-cancel-plain': ['remote.stream'],
      'p-stall': ['remote.stream'],
    })
    const unsubCancelErr = env.hostBus.registerMessageHandler(
      'p-cancel-err',
      'reject-after-accept',
      (req) => {
        const ch = req.accept()
        ch.onMessage(() => {
          void ch.cancel({ code: 'forbidden', message: 'Receiver rejected message after accept' })
        })
      },
    )
    const cancelErrAns = await env.clientBridge.handleCall('p-cancel-err', {
      kind: 'stream.send',
      hostId: env.knownHost.id,
      channel: 'reject-after-accept',
      payload: { step: 'cancel-err' },
    })
    unsubCancelErr()
    expect(cancelErrAns).toMatchObject({
      ok: false,
      code: 'forbidden',
      message: 'Receiver rejected message after accept',
    })

    // 5. Receiver accepts stream and cancels without a PortError -> unavailable (not null).
    const unsubCancelPlain = env.hostBus.registerMessageHandler(
      'p-cancel-plain',
      'abort-after-accept',
      (req) => {
        const ch = req.accept()
        ch.onMessage(() => {
          void ch.cancel()
        })
      },
    )
    const cancelPlainAns = await env.clientBridge.handleCall('p-cancel-plain', {
      kind: 'stream.send',
      hostId: env.knownHost.id,
      channel: 'abort-after-accept',
      payload: { step: 'cancel-plain' },
    })
    unsubCancelPlain()
    expect(cancelPlainAns).toMatchObject({ ok: false, code: 'unavailable' })

    // 6. Close-wait timeout protection: peer accepts and never calls `end()` -> resolves after timeout and cancels.
    const unsubStall = env.hostBus.registerMessageHandler('p-stall', 'hang-end', (req) => {
      const ch = req.accept()
      ch.onMessage(() => {
        // Intentionally never call ch.end() to exercise close-wait timeout cleanup.
      })
    })
    const stallAns = await env.clientBridge.handleCall('p-stall', {
      kind: 'stream.send',
      hostId: env.knownHost.id,
      channel: 'hang-end',
      payload: { step: 'stall' },
    })
    unsubStall()
    expect(stallAns).toEqual({ ok: true, result: null })
    expect(env.client.dataLane(env.knownHost.id)?.activeStreams ?? 0).toBe(0)
  })

  it('propagates channel.done rejection directly and cleans up open channel without unhandled rejections', async () => {
    const cancelSpy = vi.fn(async () => {})
    let rejectDone!: (error: unknown) => void
    const donePromise = new Promise<void>((_resolve, reject) => {
      rejectDone = reject
    })

    const fakeChannel: Tier2MessageChannel = {
      streamId: 1,
      pluginId: 'p-done-reject',
      channel: 'sync',
      closed: false,
      done: donePromise,
      send: async () => {},
      end: async () => {
        queueMicrotask(() => {
          rejectDone(
            new PortRequestError({
              code: 'not_found',
              message: 'No active listener registered for plugin p-done-reject on channel sync',
            }),
          )
        })
      },
      cancel: cancelSpy,
      onMessage: () => () => {},
      onEnd: () => () => {},
      onClose: () => () => {},
    }

    const fakeBus = {
      openMessageChannel: vi.fn(async () => fakeChannel),
      registerMessageHandler: vi.fn(() => () => {}),
      listPairedHosts: vi.fn(() => []),
    } as unknown as PluginStreamBus

    const bridge = new PluginRemoteBridge({
      openDataStream: () => {
        throw new Error('unused')
      },
      streamSendCloseWaitMs: 5_000,
    })
    bridge.attachBus(fakeBus)
    bridge.updatePermissions({ 'p-done-reject': ['remote.stream'] })

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const answer = await bridge.handleCall('p-done-reject', {
        kind: 'stream.send',
        hostId: '0123456789abcdef0123456789abcdef',
        channel: 'sync',
        payload: { ping: 1 },
      })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(answer).toEqual({
        ok: false,
        code: 'not_found',
        message: 'No active listener registered for plugin p-done-reject on channel sync',
      })
      expect(cancelSpy).toHaveBeenCalledTimes(1)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      bridge.dispose()
    }
  })

  it('rejects in-flight forward.open when updatePermissions revokes remote.forward or closeAllTunnels runs', async () => {
    let resolveProbe!: (stream: MuxStream) => void
    const cancelSpy = vi.fn(async () => {})
    const stubStream = { cancel: cancelSpy } as unknown as MuxStream

    const bridge = new PluginRemoteBridge({
      openDataStream: () =>
        new Promise<MuxStream>((resolve) => {
          resolveProbe = resolve
        }),
    })
    try {
      // 1. Permission revoked while forward.open preflight is still in flight.
      bridge.updatePermissions({ 'plugin-revoke': ['remote.forward'] })
      const revokedCall = bridge.handleCall('plugin-revoke', {
        kind: 'forward.open',
        hostId: '0123456789abcdef0123456789abcdef',
        remotePort: 8080,
      })
      bridge.updatePermissions({})
      resolveProbe(stubStream)

      const revokedAnswer = await revokedCall
      expect(revokedAnswer).toMatchObject({ ok: false, code: 'forbidden' })
      expect(cancelSpy).toHaveBeenCalledTimes(1)
      expect(bridge.listActiveTunnels()).toEqual([])

      // 2. Host owner clicks "Disconnect all" while forward.open preflight is still in flight.
      bridge.updatePermissions({ 'plugin-revoke': ['remote.forward'] })
      const dropCall = bridge.handleCall('plugin-revoke', {
        kind: 'forward.open',
        hostId: '0123456789abcdef0123456789abcdef',
        remotePort: 8081,
      })
      expect(bridge.closeAllTunnels('Closed by host owner')).toBe(0)
      resolveProbe(stubStream)

      const dropAnswer = await dropCall
      expect(dropAnswer).toEqual({
        ok: false,
        code: 'unavailable',
        message: 'Closed by host owner',
      })
      expect(cancelSpy).toHaveBeenCalledTimes(2)
      expect(bridge.listActiveTunnels()).toEqual([])
    } finally {
      bridge.dispose()
    }
  })
})
