// DaemonHostPool 单元测试与端到端跨机桥测试：覆盖私有套接字握手、并发 RPC、connecting 暂存队列、
// 事件转发、browser.call 防御忽略、断线清理以及 handleHostBridgeCall 跨机会话调度链路。

import { stat } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isPortError } from '@shared/port-rpc'
import type { HostStatus } from '@shared/remote/hosts'
import { connectPort } from '@shared/socket-port'
import { handleHostBridgeCall } from '../main/host-bridge'
import { DaemonHostPool } from './host-pool'

const HOST_A = '0123456789abcdef0123456789abcdef'
const HOST_B = 'fedcba9876543210fedcba9876543210'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

function sampleHost(
  id: string,
  name: string,
  state: 'connecting' | 'online' | 'offline',
): HostStatus {
  return {
    id,
    publicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    name,
    platform: 'darwin',
    version: '0.1.42',
    addresses: [],
    deviceName: 'build-box',
    addedAt: 1_700_000_000_000,
    lastOnlineAt: state === 'online' ? 1_700_000_000_000 : null,
    removed: false,
    connection:
      state === 'online'
        ? { state: 'online', relay: 'https://relay.kettu.sh', terminal: true }
        : state === 'connecting'
          ? { state: 'connecting' }
          : { state: 'offline' },
  }
}

describe('DaemonHostPool', () => {
  it('通过真实私有套接字完成握手、并发 RPC 路由、事件转发并防御性忽略 browser.call', async () => {
    const opened: string[] = []
    const ended: string[] = []
    const events: { hostId: string; event: unknown }[] = []
    const warnings: string[] = []
    const pool = new DaemonHostPool({
      opened: (hostId) => opened.push(hostId),
      ended: (hostId) => ended.push(hostId),
      event: (hostId, event) => events.push({ hostId, event }),
      warn: (message) => warnings.push(message),
    })
    cleanups.push(() => pool.stop())

    const socketPath = await pool.start()
    const client = await connectPort(socketPath)
    cleanups.push(() => client.close())

    client.onMessage((raw) => {
      const msg = raw as { type?: string; id?: number; method?: string; params?: { echo?: string } }
      if (msg.type !== 'request' || typeof msg.id !== 'number') return
      if (msg.method === 'fail.me') {
        client.send({
          type: 'error',
          id: msg.id,
          error: { code: 'not_found', message: 'missing item' },
        })
        return
      }
      client.send({
        type: 'response',
        id: msg.id,
        result: { method: msg.method, echo: msg.params?.echo },
      })
    })

    // 发送合法首包完成远端主机建连
    client.send({ type: 'daemon-host:connect', hostId: HOST_A })
    await vi.waitFor(() => expect(opened).toEqual([HOST_A]))
    expect(pool.openHosts()).toEqual([HOST_A])

    // 并发请求均能按 id 精确返回结果与错误
    const [ok1, ok2, err] = await Promise.all([
      pool.call(HOST_A, 'ping.one', { echo: 'a' }),
      pool.call(HOST_A, 'ping.two', { echo: 'b' }),
      pool.call(HOST_A, 'fail.me', {}).catch((e: unknown) => e),
    ])
    expect(ok1).toEqual({ method: 'ping.one', echo: 'a' })
    expect(ok2).toEqual({ method: 'ping.two', echo: 'b' })
    expect(isPortError(err)).toBe(true)
    expect(err).toMatchObject({ code: 'not_found', message: 'missing item' })

    // 正常事件转发，意外的 browser.call 被忽略并记录告警
    client.send({ type: 'event', event: { type: 'session.removed', sessionId: 's-1' } })
    client.send({ type: 'event', event: { type: 'browser.call', call: { id: 1 } } })
    await vi.waitFor(() => expect(warnings).toHaveLength(1))
    expect(events).toEqual([
      { hostId: HOST_A, event: { type: 'session.removed', sessionId: 's-1' } },
    ])
    expect(warnings[0]).toContain('browser.call')

    // 关闭客户端触发 ended，并拒绝新调用
    client.close()
    await vi.waitFor(() => expect(ended).toEqual([HOST_A]))
    expect(pool.openHosts()).toEqual([])
    await expect(pool.call(HOST_A, 'ping.after', {})).rejects.toMatchObject({
      code: 'host_offline',
    })

    // 停止连接池后套接字文件与目录被清理
    await pool.stop()
    await expect(stat(socketPath)).rejects.toThrow()
  })

  it('在主机 connecting 期间暂存请求并在建连后自动冲刷，放弃连接时立即失败释放', async () => {
    const pool = new DaemonHostPool({ holdMs: 5_000 })
    cleanups.push(() => pool.stop())
    const socketPath = await pool.start()

    pool.connections([
      sampleHost(HOST_A, 'Mac Studio', 'connecting'),
      sampleHost(HOST_B, 'Linux Box', 'connecting'),
    ])

    const pendingA = pool.call(HOST_A, 'projects.list', undefined)
    const pendingB = pool.call(HOST_B, 'projects.list', undefined)

    // HOST_B 转为离线，暂存请求立即以 host_offline 失败
    pool.connections([
      sampleHost(HOST_A, 'Mac Studio', 'connecting'),
      sampleHost(HOST_B, 'Linux Box', 'offline'),
    ])
    await expect(pendingB).rejects.toMatchObject({ code: 'host_offline' })

    // HOST_A 连入后，之前暂存的请求自动发送并返回结果
    const client = await connectPort(socketPath)
    cleanups.push(() => client.close())
    client.onMessage((raw) => {
      const msg = raw as { type?: string; id?: number }
      if (msg.type === 'request' && typeof msg.id === 'number') {
        client.send({ type: 'response', id: msg.id, result: [{ path: '/repo', name: 'repo' }] })
      }
    })
    client.send({ type: 'daemon-host:connect', hostId: HOST_A })

    expect(await pendingA).toEqual([{ path: '/repo', name: 'repo' }])
  })

  it('拒绝非法握手首包，并在主机中途断线时中止在途请求', async () => {
    const warnings: string[] = []
    const pool = new DaemonHostPool({ warn: (m) => warnings.push(m) })
    cleanups.push(() => pool.stop())
    const socketPath = await pool.start()

    // 非法握手包应被关闭且不加入连接池
    const bad = await connectPort(socketPath)
    let badClosed = false
    bad.onClose(() => {
      badClosed = true
    })
    bad.send({ type: 'daemon-host:connect', hostId: 'not-a-hex-id' })
    await vi.waitFor(() => expect(badClosed).toBe(true))
    expect(pool.openHosts()).toEqual([])
    expect(warnings.some((w) => w.includes('invalid handshake'))).toBe(true)

    // 正常连接发起在途请求后突然断开，应以 host_restarted 失败
    const good = await connectPort(socketPath)
    good.send({ type: 'daemon-host:connect', hostId: HOST_A })
    await vi.waitFor(() => expect(pool.openHosts()).toEqual([HOST_A]))

    const inflight = pool.call(HOST_A, 'slow.rpc', {})
    good.close()
    await expect(inflight).rejects.toMatchObject({ code: 'host_restarted' })
  })

  it('与 handleHostBridgeCall 协同完成 Daemon 到远端主机的跨机发现、Full access 创建、插话与归档', async () => {
    const pool = new DaemonHostPool()
    cleanups.push(() => pool.stop())
    const socketPath = await pool.start()
    const remote = await connectPort(socketPath)
    cleanups.push(() => remote.close())

    const received: { method: string; params: unknown }[] = []
    remote.onMessage((raw) => {
      const msg = raw as { type?: string; id?: number; method?: string; params?: unknown }
      if (msg.type !== 'request' || typeof msg.id !== 'number' || !msg.method) return
      received.push({ method: msg.method, params: msg.params })
      if (msg.method === 'projects.list') {
        remote.send({
          type: 'response',
          id: msg.id,
          result: [{ path: '/Users/dev/app', name: 'app', missing: false, archivedAt: null }],
        })
      } else if (msg.method === 'agents.list') {
        remote.send({
          type: 'response',
          id: msg.id,
          result: [
            {
              id: 'claude-code',
              name: 'Claude Code',
              harnessId: 'claude-code',
              harnessName: 'Claude Code',
              state: 'ready',
              registered: true,
              disabled: false,
              hidden: false,
            },
          ],
        })
      } else if (msg.method === 'sessions.list') {
        remote.send({ type: 'response', id: msg.id, result: [] })
      } else if (msg.method === 'sessions.create') {
        remote.send({
          type: 'response',
          id: msg.id,
          result: { id: 'sess-remote-1', title: 'Run tests', status: 'running' },
        })
      } else if (msg.method === 'sessions.toolSend') {
        remote.send({ type: 'response', id: msg.id, result: { delivered: 'interrupted' } })
      } else if (msg.method === 'sessions.toolArchive' || msg.method === 'sessions.archive') {
        remote.send({ type: 'response', id: msg.id, result: null })
      }
    })
    remote.send({ type: 'daemon-host:connect', hostId: HOST_A })
    await vi.waitFor(() => expect(pool.openHosts()).toEqual([HOST_A]))

    const hosts = [
      sampleHost(HOST_A, 'MacBook Pro', 'online'),
      sampleHost(HOST_B, 'Offline Box', 'offline'),
    ]
    const bridge = (call: Parameters<typeof handleHostBridgeCall>[0]['call']) =>
      handleHostBridgeCall({
        call,
        hosts,
        openHostIds: new Set(pool.openHosts()),
        callHost: (hostId, method, payload) => pool.call(hostId, method, payload),
      })

    // 1. 列出跨机目标：在线主机透明列出项目与 Agent，离线主机标 offline
    const listed = await bridge({ kind: 'list_targets' })
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error('expected ok')
    expect(listed.data).toEqual([
      {
        hostId: HOST_A,
        name: 'MacBook Pro',
        platform: 'darwin',
        online: true,
        self: false,
        projects: [{ path: '/Users/dev/app', name: 'app' }],
        agents: [
          {
            id: 'claude-code',
            name: 'Claude Code',
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            ready: true,
            status: 'ready',
            mcp: true,
          },
        ],
        load: { cpuPct: null, memPct: null, workingSessions: 0 },
      },
      {
        hostId: HOST_B,
        name: 'Offline Box',
        platform: 'darwin',
        online: false,
        self: false,
        projects: [],
        agents: [],
        load: null,
      },
    ])

    // 2. 远端创建 Full access 会话
    const created = await bridge({
      kind: 'create_session',
      hostId: HOST_A,
      params: {
        agentId: 'claude-code',
        projectPath: '/Users/dev/app',
        prompt: [{ type: 'text', text: 'run integration suite' }],
        options: { mode: 'bypassPermissions' },
      },
    })
    expect(created).toEqual({
      ok: true,
      data: { id: 'sess-remote-1', title: 'Run tests', status: 'running' },
    })
    expect(received.find((item) => item.method === 'sessions.create')?.params).toMatchObject({
      options: { mode: 'bypassPermissions' },
    })

    // 3. 向远端会话紧急插话 + 归档
    const sent = await bridge({
      kind: 'send_session',
      hostId: HOST_A,
      sessionId: 'sess-remote-1',
      text: 'focus on daemon tests',
      now: true,
    })
    expect(sent).toEqual({ ok: true, data: { delivered: 'interrupted' } })

    const archived = await bridge({
      kind: 'archive_session',
      hostId: HOST_A,
      sessionId: 'sess-remote-1',
    })
    expect(archived).toEqual({ ok: true, data: null })

    // 4. 离线主机调用清晰返回 offline 错误
    const offlineRes = await bridge({
      kind: 'archive_session',
      hostId: HOST_B,
      sessionId: 'sess-x',
    })
    expect(offlineRes).toMatchObject({ ok: false, code: 'offline' })
  })
})
