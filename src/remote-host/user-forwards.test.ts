// 受控回环端口转发（core:forward）与只读回环端口发现（core:ports）测试：
// 覆盖默认关闭拒绝、非回环地址拒绝、内部屏蔽端口拦截、真实回环 TCP 往返与半关闭、
// 单设备 64 并发隧道上限、双方向空闲超时自动断开以及端口发现脱敏解析。

import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPair } from '@shared/remote/noise'
import type { MuxStream } from '@shared/remote/stream-mux'
import { MAX_USER_FORWARDS_PER_DEVICE } from '@shared/remote/user-forwards'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DataLaneRouter } from './data-lane'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts, memoryTransports } from './testing/memory'
import {
  discoverRemoteLoopbackPorts,
  parseLsofMachineOutput,
  parseNetstatOutput,
  parseProcNetTcp,
  UserForwardsService,
  type UserForwardsServiceOptions,
} from './user-forwards'

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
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

function readStreamAll(stream: MuxStream): Promise<Uint8Array> {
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

async function startTcpServer(
  onConnection: (socket: net.Socket) => void,
  options: { allowHalfOpen?: boolean } = {},
): Promise<{ port: number; sockets: Set<net.Socket>; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer({ allowHalfOpen: options.allowHalfOpen ?? false }, (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    onConnection(socket)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as net.AddressInfo
  const close = async (): Promise<void> => {
    for (const socket of [...sockets]) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  cleanups.push(close)
  return { port: address.port, sockets, close }
}

async function setupEnv(serviceOptions: Partial<UserForwardsServiceOptions> = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-user-forwards-'))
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

  const router = new DataLaneRouter()
  let enabled = false
  const service = new UserForwardsService({
    allowUserForwards: () => enabled,
    log,
    ...serviceOptions,
  })
  service.register(router)

  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity,
    pairing,
    host: { name: 'DevBox', platform: process.platform, version: '1.0.0-test' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    dataLaneRouter: router,
    changed: () => {},
    log,
  })

  const knownHost = (await hosts.add({
    publicKey: base64(hostKey.publicKey),
    name: 'DevBox',
    platform: process.platform,
    version: '1.0.0-test',
    addresses: [{ host: '127.0.0.1', port: 47821 }],
    deviceName: 'Laptop',
  }))!

  const client = new HostClient({
    key: deviceKey,
    hosts,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
    name: () => 'Laptop',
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

  cleanups.push(async () => {
    service.closeAll()
    await client.stop()
    await server.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })

  return {
    server,
    client,
    service,
    paired,
    knownHost,
    setEnabled: (value: boolean) => {
      enabled = value
    },
  }
}

describe('受控回环端口转发安全边界与代理生命周期 (core:forward)', () => {
  it('默认关闭时立即以 forbidden 拒绝转发与端口发现', async () => {
    const tcp = await startTcpServer((socket) => socket.end('ok'))
    const env = await setupEnv()

    await expect(
      env.client.openDataStream(
        env.knownHost.id,
        { kind: 'core', service: 'forward' },
        { host: '127.0.0.1', port: tcp.port },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' })

    await expect(
      discoverRemoteLoopbackPorts(
        (id, target, meta, opts) => env.client.openDataStream(id, target, meta, opts),
        env.knownHost.id,
      ),
    ).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('严格拒绝任何非字面量回环地址（局域网 IP、域名、localhost、0.0.0.0）与非法端口', async () => {
    const env = await setupEnv({ allowUserForwards: () => true })

    for (const badHost of [
      '192.168.1.10',
      '10.0.0.1',
      '0.0.0.0',
      '::',
      '127.0.0.2',
      'localhost',
      'example.com',
      '[::1]',
      ' 127.0.0.1',
    ]) {
      await expect(
        env.client.openDataStream(
          env.knownHost.id,
          { kind: 'core', service: 'forward' },
          { host: badHost, port: 3000 },
        ),
      ).rejects.toMatchObject({ code: 'forbidden' })
    }

    for (const badPort of [0, -1, 65536, 3.14, '3000', null]) {
      await expect(
        env.client.openDataStream(
          env.knownHost.id,
          { kind: 'core', service: 'forward' },
          { host: '127.0.0.1', port: badPort },
        ),
      ).rejects.toMatchObject({ code: 'invalid_params' })
    }
  })

  it('显式拦截被屏蔽的 Kettu 内部 MCP 端口', async () => {
    const mcpServer = await startTcpServer((socket) => socket.end('secret-mcp'))
    const env = await setupEnv({
      allowUserForwards: () => true,
      isBlockedPort: (port) => port === mcpServer.port,
    })

    await expect(
      env.client.openDataStream(
        env.knownHost.id,
        { kind: 'core', service: 'forward' },
        { host: '127.0.0.1', port: mcpServer.port },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(env.service.activeCount()).toBe(0)
  })

  it('完成真实本机回环 TCP 全双工数据往返与双向半关闭（allowHalfOpen）', async () => {
    // 服务端等待客户端发送完毕并半关闭（TCP FIN）后，再将校验汇总结果回写后半关闭
    const tcp = await startTcpServer(
      (socket) => {
        const received: Buffer[] = []
        socket.on('data', (chunk) => received.push(chunk))
        socket.on('end', () => {
          const all = Buffer.concat(received)
          const response = Buffer.concat([Buffer.from(`ECHO:${all.length}:`), all])
          socket.end(response)
        })
      },
      { allowHalfOpen: true },
    )
    const env = await setupEnv({ allowUserForwards: () => true })

    const stream = await env.client.openDataStream(
      env.knownHost.id,
      { kind: 'core', service: 'forward' },
      { host: '127.0.0.1', port: tcp.port },
    )
    const replyPromise = readStreamAll(stream)

    // 发送超过 256 KiB 的分块二进制数据以验证 StreamMux 信用流控与切片传输
    const payload = new Uint8Array(260 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff
    await stream.write(payload.subarray(0, 100 * 1024))
    await stream.write(payload.subarray(100 * 1024))
    await stream.end()

    const reply = await replyPromise
    const prefix = new TextEncoder().encode(`ECHO:${payload.length}:`)
    expect(reply.subarray(0, prefix.length)).toEqual(prefix)
    expect(reply.subarray(prefix.length)).toEqual(payload)

    await vi.waitFor(() => expect(env.service.activeCount(env.paired.id)).toBe(0))
  })

  it('强制执行单设备最大 64 条并发隧道上限，释放后可继续新建', async () => {
    const tcp = await startTcpServer(() => {
      // 保持长连接不主动关闭
    })
    const env = await setupEnv({ allowUserForwards: () => true })
    expect(MAX_USER_FORWARDS_PER_DEVICE).toBe(64)

    const streams: MuxStream[] = []
    for (let i = 0; i < MAX_USER_FORWARDS_PER_DEVICE; i++) {
      const s = await env.client.openDataStream(
        env.knownHost.id,
        { kind: 'core', service: 'forward' },
        { host: '127.0.0.1', port: tcp.port },
      )
      streams.push(s)
    }
    expect(env.service.activeCount(env.paired.id)).toBe(64)

    // 第 65 条并发连接必须以 busy 拒绝
    await expect(
      env.client.openDataStream(
        env.knownHost.id,
        { kind: 'core', service: 'forward' },
        { host: '127.0.0.1', port: tcp.port },
      ),
    ).rejects.toMatchObject({ code: 'busy' })

    // 取消其中 1 条后释放槽位，再次建连恢复成功
    await streams.pop()!.cancel()
    await vi.waitFor(() => expect(env.service.activeCount(env.paired.id)).toBe(63))

    const replacement = await env.client.openDataStream(
      env.knownHost.id,
      { kind: 'core', service: 'forward' },
      { host: '127.0.0.1', port: tcp.port },
    )
    streams.push(replacement)
    expect(env.service.activeCount(env.paired.id)).toBe(64)

    await Promise.all(streams.map((s) => s.cancel()))
    await vi.waitFor(() => expect(env.service.activeCount(env.paired.id)).toBe(0))
  })

  it('双向零字节流动达到空闲超时后自动断开隧道并释放槽位', async () => {
    const tcp = await startTcpServer((socket) => {
      socket.on('data', (chunk) => socket.write(chunk))
    })
    const env = await setupEnv({
      allowUserForwards: () => true,
      idleTimeoutMs: 120,
    })

    const stream = await env.client.openDataStream(
      env.knownHost.id,
      { kind: 'core', service: 'forward' },
      { host: '127.0.0.1', port: tcp.port },
    )
    let closeErrorCode: string | undefined
    stream.onClose((err) => {
      closeErrorCode = err?.code
    })
    stream.onData((chunk) => stream.consume(chunk.length))

    // 在超时窗口内有数据往来，应重置空闲计时器保持存活
    await new Promise((r) => setTimeout(r, 60))
    await stream.write(new Uint8Array([1, 2, 3]))
    await new Promise((r) => setTimeout(r, 60))
    expect(stream.closed).toBe(false)

    // 之后彻底静默超过 120ms，应自动以 timeout 关闭并释放全部资源
    await vi.waitFor(() => expect(stream.closed).toBe(true), { timeout: 2000 })
    expect(closeErrorCode).toBe('timeout')
    await vi.waitFor(() => expect(env.service.activeCount(env.paired.id)).toBe(0))
  })
})

describe('只读回环端口发现与脱敏解析 (core:ports)', () => {
  it('过滤非回环地址与屏蔽的内部 MCP 端口，并彻底脱敏进程名不泄露命令行参数', async () => {
    const env = await setupEnv({
      allowUserForwards: () => true,
      isBlockedPort: (port) => port === 48999,
      probeListeningPorts: async () => [
        {
          host: '127.0.0.1',
          port: 5173,
          process: '/usr/local/bin/node vite --token=SUPER_SECRET_TOKEN',
        },
        { host: '::1', port: 3000, process: 'python3 -m http.server --secret=abc' },
        // 内部 MCP 屏蔽端口必须被剔除
        { host: '127.0.0.1', port: 48999, process: 'kettu-mcp' },
        // 非回环主机必须被剔除
        { host: '192.168.1.20' as '127.0.0.1', port: 8080, process: 'nginx' },
        // 重复监听条目的去重
        { host: '127.0.0.1', port: 5173, process: 'node' },
      ],
    })

    const ports = await discoverRemoteLoopbackPorts(
      (id, target, meta, opts) => env.client.openDataStream(id, target, meta, opts),
      env.knownHost.id,
    )

    expect(ports).toEqual([
      { host: '::1', port: 3000, process: 'python3' },
      { host: '127.0.0.1', port: 5173, process: 'node' },
    ])
    expect(JSON.stringify(ports)).not.toContain('SUPER_SECRET_TOKEN')
    expect(JSON.stringify(ports)).not.toContain('secret=abc')
    expect(JSON.stringify(ports)).not.toContain('48999')
  })

  it('正确解析 Linux /proc/net/tcp*、macOS lsof 与 Windows netstat 的纯回环 LISTEN 输出', () => {
    const procTcp4 = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345',
      '   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12346',
      '   2: 0100007F:0BB9 0100007F:C000 01 00000000:00000000 00:00000000 00000000  1000        0 12347',
    ].join('\n')
    expect(parseProcNetTcp(procTcp4, false, true)).toEqual([
      { host: '127.0.0.1', port: 3000, inode: '12345' },
    ])

    const procTcp6 = [
      '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 00000000000000000000000001000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 22222',
      '   1: 0000000000000000FFFF00000100007F:1F91 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 22223',
    ].join('\n')
    expect(parseProcNetTcp(procTcp6, true, true)).toEqual([
      { host: '::1', port: 5173, inode: '22222' },
      { host: '127.0.0.1', port: 8081, inode: '22223' },
    ])

    const lsofOut = [
      'p1001',
      'cnode\\x20--secret=leak',
      'n127.0.0.1:5173',
      'n*:8080',
      'p1002',
      'cpython3',
      'n[::1]:8000',
      'n192.168.1.9:9000',
    ].join('\n')
    expect(parseLsofMachineOutput(lsofOut)).toEqual([
      { host: '127.0.0.1', port: 5173, process: 'node' },
      { host: '::1', port: 8000, process: 'python3' },
    ])

    const netstatOut = [
      '  TCP    127.0.0.1:4000         0.0.0.0:0              LISTENING       4321',
      '  TCP    [::1]:4001             [::]:0                 LISTENING       4322',
      '  TCP    0.0.0.0:80             0.0.0.0:0              LISTENING       4323',
      '  TCP    127.0.0.1:4002         127.0.0.1:55555        ESTABLISHED     4324',
    ].join('\n')
    expect(parseNetstatOutput(netstatOut)).toEqual([
      { host: '127.0.0.1', port: 4000 },
      { host: '::1', port: 4001 },
    ])
  })

  it('supports optional allowLanForwards and host-side listListeningPorts', async () => {
    const { parseUserForwardMeta } = await import('@shared/remote/user-forwards')
    expect(parseUserForwardMeta({ host: '192.168.1.50', port: 5432 })).toMatchObject({
      ok: false,
      code: 'forbidden',
    })
    expect(parseUserForwardMeta({ host: '192.168.1.50', port: 5432 }, { allowLan: true })).toEqual({
      ok: true,
      target: { host: '192.168.1.50', port: 5432 },
    })
    expect(parseUserForwardMeta({ host: '0.0.0.0', port: 80 }, { allowLan: true })).toMatchObject({
      ok: false,
      code: 'invalid_params',
    })
  })
})
