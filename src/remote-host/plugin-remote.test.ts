// Tier 2 插件远程数据原语端到端桥接测试（基于真实 Noise_IK + StreamMux + DataLaneRouter）：
// 覆盖 hosts.list 脱敏、forward.{listPorts,open,close,list}（含未开隧道 forbidden、真实 TCP 转发、
// 跨插件关闭隔离、一键断开全部、插件禁用/失权自动清理残留隧道）、inbox.{status,send}（含目录/缺失拒绝、
// 真实流式落盘 + SHA-256 校验、对端拒绝映射为 rejected）与 stream.send / remote.message 按 pluginId 严格隔离。

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PLUGIN_REMOTE_INBOX_MAX_BYTES,
  type PluginRemoteCall,
  type PluginRemoteForwardTunnel,
  type PluginRemoteHostSummary,
  type PluginRemoteInboxSendResult,
  type PluginRemoteInboxStatus,
  type PluginRemotePortSummary,
} from '@shared/plugin-remote'
import { generateKeyPair } from '@shared/remote/noise'
import { DEFAULT_REMOTE_INBOX_SETTINGS, type RemoteInboxSettings } from '@shared/settings'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DataLaneRouter } from './data-lane'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { HostInboxService } from './inbox'
import { PairingCodes } from './pairing'
import { PluginRemoteBridge, type PluginRemoteInboundMessage } from './plugin-remote'
import { attachPluginStreamBus, createPluginStreamBus } from './plugin-stream-bus'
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
    }, 5_000)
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
  const deviceKey = await generateKeyPair()
  const pairedDevice = (await devices.add({
    publicKey: base64(deviceKey.publicKey),
    name: 'DevMac',
    kind: 'desktop',
    platform: 'macOS',
    model: 'MacBook Pro',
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
    knownHost,
    pairedDevice,
    hostInboxDir,
    hostBridge,
    clientBridge,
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
})
