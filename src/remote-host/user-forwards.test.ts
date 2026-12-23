// 受控回环端口转发（core:forward）与只读回环端口发现（core:ports）测试：
// 覆盖默认关闭拒绝、非回环地址拒绝、内部屏蔽端口拦截、真实回环 TCP 往返与半关闭、
// 单设备 64 并发隧道上限、双方向空闲超时自动断开以及端口发现脱敏解析。

import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PortError } from '@shared/port-rpc'
import { generateKeyPair } from '@shared/remote/noise'
import { StreamMux, type MuxStream } from '@shared/remote/stream-mux'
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
    socket.on('error', () => {})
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
    await vi.waitFor(() => expect(stream.closed).toBe(true), { timeout: 10_000 })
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

function createMockSocket(remoteAddress: string | undefined): {
  socket: net.Socket
  written: Buffer[]
  destroyedRef: { value: boolean }
} {
  const emitter = new EventEmitter()
  const written: Buffer[] = []
  const destroyedRef = { value: false }
  const socket = Object.assign(emitter, {
    remoteAddress,
    readyState: 'opening',
    writable: true,
    get destroyed() {
      return destroyedRef.value
    },
    pause: () => socket,
    resume: () => socket,
    write: (chunk: Uint8Array | Buffer) => {
      written.push(Buffer.from(chunk))
      return true
    },
    end: () => socket,
    destroy: () => {
      if (!destroyedRef.value) {
        destroyedRef.value = true
        queueMicrotask(() => emitter.emit('close'))
      }
      return socket
    },
  }) as unknown as net.Socket
  queueMicrotask(() => {
    if (!destroyedRef.value) {
      ;(socket as unknown as { readyState: string }).readyState = 'open'
      emitter.emit('connect')
    }
  })
  return { socket, written, destroyedRef }
}

describe('allowLanForwards loopback alias, DNS, and post-connect remoteAddress guards', () => {
  it('blocks internal loopback ports across all loopback aliases and unspecified addresses when allowLanForwards is enabled', async () => {
    const blockedServer = await startTcpServer((socket) => socket.end('internal-secret'))
    const connectSpy = vi.fn(() => {
      throw new Error(
        'connect must not be called for blocked loopback aliases or unspecified hosts',
      )
    })
    const env = await setupEnv({
      allowUserForwards: () => true,
      allowLanForwards: () => true,
      isBlockedPort: (port) => port === blockedServer.port,
      connect: connectSpy,
    })

    const blockedLoopbackAliases = [
      '127.0.0.1',
      '::1',
      'localhost',
      'localhost.',
      'sub.localhost',
      '127.0.0.2',
      '127.1',
      '0177.0.0.1',
      '0x7f000001',
      '2130706433',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '0:0:0:0:0:0:0:1',
    ]

    for (const host of blockedLoopbackAliases) {
      await expect(
        env.client.openDataStream(
          env.knownHost.id,
          { kind: 'core', service: 'forward' },
          { host, port: blockedServer.port },
        ),
        host,
      ).rejects.toMatchObject({ code: 'forbidden' })
    }

    const unspecifiedHosts = [
      '0.0.0.0',
      '0',
      '0.0.0.1',
      '::',
      '::0',
      '0:0:0:0:0:0:0:0',
      '::ffff:0.0.0.0',
      '::ffff:0:0',
    ]

    for (const host of unspecifiedHosts) {
      await expect(
        env.client.openDataStream(
          env.knownHost.id,
          { kind: 'core', service: 'forward' },
          { host, port: blockedServer.port },
        ),
        host,
      ).rejects.toMatchObject({ code: 'invalid_params' })
    }

    expect(connectSpy).not.toHaveBeenCalled()
    expect(env.service.activeCount()).toBe(0)
  })

  it('rejects cloud metadata, link-local, CGNAT, and public IPs directly and via DNS resolution under allowLanForwards', async () => {
    const blockedPort = 48765
    const lookupMap: Record<string, Array<{ address: string; family: 4 | 6 }>> = {
      'rebind-loopback.lan': [{ address: '127.0.0.1', family: 4 }],
      'rebind-v4mapped.lan': [{ address: '::ffff:127.0.0.1', family: 6 }],
      'rebind-metadata.lan': [{ address: '169.254.169.254', family: 4 }],
      'rebind-linklocal.lan': [{ address: 'fe80::1%en0', family: 6 }],
      'rebind-public.lan': [{ address: '8.8.8.8', family: 4 }],
      'rebind-unspec.lan': [{ address: '0.0.0.0', family: 4 }],
      'mixed-blocked.lan': [
        { address: '192.168.1.50', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    }

    const env = await setupEnv({
      allowUserForwards: () => true,
      allowLanForwards: () => true,
      isBlockedPort: (port) => port === blockedPort,
      lookup: async (hostname) => lookupMap[hostname] ?? [],
    })

    for (const directHost of [
      '169.254.169.254',
      'fe80::1',
      '::ffff:169.254.169.254',
      '100.100.100.200',
      '8.8.8.8',
      '2606:4700:4700::1111',
    ]) {
      await expect(
        env.client.openDataStream(
          env.knownHost.id,
          { kind: 'core', service: 'forward' },
          { host: directHost, port: 80 },
        ),
        directHost,
      ).rejects.toMatchObject({ code: 'forbidden' })
    }

    for (const [hostname, port] of [
      ['rebind-loopback.lan', blockedPort],
      ['rebind-v4mapped.lan', blockedPort],
      ['mixed-blocked.lan', blockedPort],
      ['rebind-metadata.lan', 80],
      ['rebind-linklocal.lan', 80],
      ['rebind-public.lan', 80],
      ['rebind-unspec.lan', 80],
    ] as const) {
      await expect(
        env.client.openDataStream(
          env.knownHost.id,
          { kind: 'core', service: 'forward' },
          { host: hostname, port },
        ),
        `${hostname}:${port}`,
      ).rejects.toMatchObject({ code: 'forbidden' })
    }

    expect(env.service.activeCount()).toBe(0)
  })

  it('rejects forbidden post-connect socket.remoteAddress before data transfer and destroys the socket', async () => {
    const blockedPort = 48766
    const cases: Array<{ remoteAddress: string | undefined; port: number }> = [
      { remoteAddress: '127.0.0.1', port: blockedPort },
      { remoteAddress: '127.0.0.2', port: blockedPort },
      { remoteAddress: '::1', port: blockedPort },
      { remoteAddress: '::ffff:127.0.0.1', port: blockedPort },
      { remoteAddress: '169.254.169.254', port: 80 },
      { remoteAddress: 'fe80::1%en0', port: 80 },
      { remoteAddress: '8.8.8.8', port: 80 },
      { remoteAddress: '0.0.0.0', port: 80 },
      { remoteAddress: undefined, port: 80 },
    ]

    for (const testCase of cases) {
      const created: Array<ReturnType<typeof createMockSocket>> = []
      const env = await setupEnv({
        allowUserForwards: () => true,
        allowLanForwards: () => true,
        isBlockedPort: (port) => port === blockedPort,
        connect: () => {
          const mock = createMockSocket(testCase.remoteAddress)
          created.push(mock)
          return mock.socket
        },
      })

      await expect(
        env.client.openDataStream(
          env.knownHost.id,
          { kind: 'core', service: 'forward' },
          { host: 'rebind.lan', port: testCase.port },
        ),
        `remoteAddress=${String(testCase.remoteAddress)} port=${testCase.port}`,
      ).rejects.toMatchObject({ code: 'forbidden' })

      expect(created).toHaveLength(1)
      expect(created[0]!.destroyedRef.value).toBe(true)
      expect(created[0]!.written).toEqual([])
      expect(env.service.activeCount()).toBe(0)
    }
  })

  it('allows valid RFC1918/ULA LAN and non-blocked loopback forwards and drops only non-loopback tunnels on dropNonLoopback', async () => {
    const loopbackServer = await startTcpServer((socket) => {
      socket.on('data', (chunk) => socket.write(chunk))
    })

    // 1. Valid non-blocked loopback aliases over real loopback TCP.
    const realEnv = await setupEnv({
      allowUserForwards: () => true,
      allowLanForwards: () => true,
      isBlockedPort: (port) => port === loopbackServer.port + 1,
    })

    for (const alias of ['localhost', '127.1', '::ffff:127.0.0.1']) {
      const stream = await realEnv.client.openDataStream(
        realEnv.knownHost.id,
        { kind: 'core', service: 'forward' },
        { host: alias, port: loopbackServer.port },
      )
      await stream.write(new TextEncoder().encode('ping'))
      const echoed = await new Promise<string>((resolve, reject) => {
        stream.onData((chunk) => {
          stream.consume(chunk.length)
          resolve(new TextDecoder().decode(chunk))
        })
        stream.onClose((err) => reject(err ?? new Error('closed')))
      })
      expect(echoed, alias).toBe('ping')
      await stream.cancel()
    }
    await vi.waitFor(() => expect(realEnv.service.activeCount()).toBe(0))

    // 2. Valid RFC1918, ULA, and mixed-DNS mDNS LAN forwards + accurate dropNonLoopback classification.
    const connectedHosts: string[] = []
    let lanEnabled = true
    const mockEnv = await setupEnv({
      allowUserForwards: () => true,
      allowLanForwards: () => lanEnabled,
      lookup: async (hostname) => {
        if (hostname === 'nas.local') {
          // Typical mDNS response with both link-local IPv6 and RFC1918 IPv4.
          return [
            { address: 'fe80::1%en0', family: 6 },
            { address: '192.168.1.50', family: 4 },
          ]
        }
        return [{ address: '127.0.0.1', family: 4 }]
      },
      connect: (host) => {
        connectedHosts.push(host)
        return createMockSocket(host).socket
      },
    })

    const lanByName = await mockEnv.client.openDataStream(
      mockEnv.knownHost.id,
      { kind: 'core', service: 'forward' },
      { host: 'nas.local', port: 5432 },
    )
    const lanByUla = await mockEnv.client.openDataStream(
      mockEnv.knownHost.id,
      { kind: 'core', service: 'forward' },
      { host: 'fd00::1', port: 8080 },
    )
    const loopbackAlias = await mockEnv.client.openDataStream(
      mockEnv.knownHost.id,
      { kind: 'core', service: 'forward' },
      { host: 'localhost', port: 3000 },
    )

    // Link-local fe80::1%en0 was filtered out so nas.local dialed RFC1918 192.168.1.50 directly.
    expect(connectedHosts).toEqual(['192.168.1.50', 'fd00::1', '127.0.0.1'])
    expect(mockEnv.service.activeCount()).toBe(3)

    // Disabling LAN forwarding drops RFC1918 and ULA tunnels while retaining loopback aliases.
    lanEnabled = false
    mockEnv.service.dropNonLoopback()
    await vi.waitFor(() => expect(lanByName.closed).toBe(true))
    await vi.waitFor(() => expect(lanByUla.closed).toBe(true))
    expect(loopbackAlias.closed).toBe(false)
    expect(mockEnv.service.activeCount()).toBe(1)

    await loopbackAlias.cancel()
    await vi.waitFor(() => expect(mockEnv.service.activeCount()).toBe(0))
  })
})

describe('discoverRemoteLoopbackPorts and bridgeStreamAndSocket edge-case resilience', () => {
  it('returns parsed loopback ports even when peer response and EOF arrive before client stream.end settles', async () => {
    let releaseClientEnd!: () => void
    const peer: { initiator?: StreamMux; responder?: StreamMux } = {}

    const initiator = new StreamMux({
      role: 'initiator',
      transport: {
        sendJson: async (message) => {
          if (message.type === 'stream.end') {
            await new Promise<void>((resolve) => {
              releaseClientEnd = resolve
            })
          }
          queueMicrotask(() => peer.responder?.handleJson(structuredClone(message)))
        },
        sendBytes: async (stream, data) => {
          const copy = data.slice()
          queueMicrotask(() => peer.responder?.handleBytes(stream, copy))
        },
      },
    })

    const responder = new StreamMux({
      role: 'responder',
      transport: {
        sendJson: async (message) => {
          queueMicrotask(() => peer.initiator?.handleJson(structuredClone(message)))
        },
        sendBytes: async (stream, data) => {
          const copy = data.slice()
          queueMicrotask(() => peer.initiator?.handleBytes(stream, copy))
        },
      },
      onIncoming: (req) => {
        const s = req.accept()
        void (async () => {
          await s.write(
            new TextEncoder().encode(
              JSON.stringify([{ host: '127.0.0.1', port: 5173, process: 'vite' }]),
            ),
          )
          await s.end()
          // Release client end only after server payload + stream.end have been queued.
          await vi.waitFor(() => expect(releaseClientEnd).toBeTypeOf('function'))
          releaseClientEnd()
        })()
      },
    })
    peer.initiator = initiator
    peer.responder = responder

    const ports = await discoverRemoteLoopbackPorts(
      (_hostId, target, meta, opts) =>
        initiator.openStream(target, {
          ...(meta !== undefined ? { meta } : {}),
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
        }),
      'host-1',
    )

    expect(ports).toEqual([{ host: '127.0.0.1', port: 5173, process: 'vite' }])
    expect(initiator.activeCount).toBe(0)
    await vi.waitFor(() => expect(responder.activeCount).toBe(0))
  })

  it('honors timeoutMs and AbortSignal during discoverRemoteLoopbackPorts read against a silent peer', async () => {
    const peer: { initiator?: StreamMux; responder?: StreamMux } = {}
    const initiator = new StreamMux({
      role: 'initiator',
      transport: {
        sendJson: async (msg) => {
          queueMicrotask(() => peer.responder?.handleJson(structuredClone(msg)))
        },
        sendBytes: async (stream, data) => {
          const copy = data.slice()
          queueMicrotask(() => peer.responder?.handleBytes(stream, copy))
        },
      },
    })
    const responder = new StreamMux({
      role: 'responder',
      transport: {
        sendJson: async (msg) => {
          queueMicrotask(() => peer.initiator?.handleJson(structuredClone(msg)))
        },
        sendBytes: async (stream, data) => {
          const copy = data.slice()
          queueMicrotask(() => peer.initiator?.handleBytes(stream, copy))
        },
      },
      onIncoming: (req) => {
        // Accept stream and intentionally stay silent without writing or ending.
        req.accept()
      },
    })
    peer.initiator = initiator
    peer.responder = responder

    const openFn = (
      _hostId: string,
      target: Parameters<StreamMux['openStream']>[0],
      meta?: Record<string, unknown>,
      opts?: { timeoutMs?: number; signal?: AbortSignal },
    ) =>
      initiator.openStream(target, {
        ...(meta !== undefined ? { meta } : {}),
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
      })

    await expect(
      discoverRemoteLoopbackPorts(openFn, 'host-1', { timeoutMs: 40 }),
    ).rejects.toMatchObject({ code: 'timeout' })
    expect(initiator.activeCount).toBe(0)
    await vi.waitFor(() => expect(responder.activeCount).toBe(0))

    const ac = new AbortController()
    const pending = discoverRemoteLoopbackPorts(openFn, 'host-1', {
      timeoutMs: 5_000,
      signal: ac.signal,
    })
    await vi.waitFor(() => expect(initiator.activeCount).toBe(1))
    ac.abort(new Error('user cancelled port scan'))
    await expect(pending).rejects.toThrow('user cancelled port scan')
    expect(initiator.activeCount).toBe(0)
    await vi.waitFor(() => expect(responder.activeCount).toBe(0))
  })

  it('cancels the mux stream and frees the forward slot when stream.write or stream.end fails', async () => {
    for (const mode of ['write', 'end'] as const) {
      const mockSocket = createMockSocket('127.0.0.1')
      const service = new UserForwardsService({
        allowUserForwards: () => true,
        connect: () => mockSocket.socket,
      })

      let closed = false
      let cancelled = false
      const closeListeners = new Set<(error?: PortError) => void>()
      const fakeStream: MuxStream = {
        id: 1,
        target: { kind: 'core', service: 'forward' },
        sendCredit: 65_536,
        receiveWindow: 65_536,
        localEnded: false,
        remoteEnded: false,
        get closed() {
          return closed
        },
        done: Promise.resolve(),
        write: async () => {
          if (mode === 'write') throw new Error('transport write failed')
        },
        end: async () => {
          if (mode === 'end') throw new Error('transport end failed')
        },
        cancel: async () => {
          cancelled = true
          if (!closed) {
            closed = true
            for (const fn of closeListeners) fn({ code: 'unavailable', message: 'cancelled' })
          }
        },
        onData: () => () => {},
        onEnd: () => () => {},
        onClose: (fn) => {
          closeListeners.add(fn)
          return () => closeListeners.delete(fn)
        },
        consume: () => {},
        grantCredit: () => {},
      }

      const router = new DataLaneRouter()
      service.register(router)

      let accepted = false
      router.dispatch({
        streamId: 1,
        device: {
          id: 'dev-1',
          publicKey: 'pk',
          name: 'Laptop',
          kind: 'desktop',
          platform: 'macOS',
          model: 'MacBook',
          addedAt: Date.now(),
          lastConnectedAt: null,
          account: null,
        },
        via: 'direct',
        target: { kind: 'core', service: 'forward' },
        initWindow: 65_536,
        meta: { host: '127.0.0.1', port: 3000 },
        accept: () => {
          accepted = true
          return fakeStream
        },
        reject: () => {
          throw new Error('unexpected reject')
        },
      })

      await vi.waitFor(() => expect(accepted).toBe(true))
      expect(service.activeCount('dev-1')).toBe(1)

      if (mode === 'write') {
        mockSocket.socket.emit('data', Buffer.from('hello'))
      } else {
        mockSocket.socket.emit('end')
      }

      await vi.waitFor(() => expect(cancelled).toBe(true))
      expect(mockSocket.destroyedRef.value).toBe(true)
      expect(service.activeCount('dev-1')).toBe(0)
      service.closeAll()
    }
  })
})
