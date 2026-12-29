// 托管 SSH 远端端口探测解析、本地 127.0.0.1 隧道转发安全边界与全生命周期自动回收集成测试。

import { generateKeyPairSync } from 'node:crypto'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { Server as SshServer, utils as sshUtils, type Connection } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ManagedSshServer,
  SshAuditRecord,
  SshCredentialMeta,
  SshPortForward,
  SshSecretsPush,
  SshVaultSnapshot,
} from '@shared/ssh-vault'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'
import { parseRemoteListeningPorts, parseRemoteListeningPortsOutput } from './port-forward'
import {
  SSH_FORWARD_PORT,
  SSH_LIST_PORTS,
  SSH_STOP_FORWARD,
  SshTools,
  type SshAlertDraft,
} from './tools'

interface MockForwardSshd {
  port: number
  fingerprint: string
  algorithm: string
  /** 主动踢断所有已连接 SSH 客户端，用于模拟远端网络断连。 */
  dropAllClients(): void
  close(): Promise<void>
}

function generateRsaPem(): { privateKey: string } {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  return { privateKey }
}

/** 启动本地测试 HTTP 服务（模拟远端服务器上的 Web 服务）。 */
async function startLocalHttpBackend(body: string): Promise<{
  port: number
  close(): Promise<void>
}> {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`${body}:${req.url ?? '/'}`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/** 发送一次本地 HTTP GET 请求，验证本地隧道连通性或端口已关闭。 */
function httpGetText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      res.once('error', reject)
    })
    req.once('error', reject)
    req.setTimeout(3000, () => req.destroy(new Error('HTTP request timed out')))
  })
}

interface TrackedForwardServer {
  server: net.Server
  closed: boolean
  closePromise: Promise<void>
}

/**
 * Tracks net.Server instances created by SshPortForwardManager by bound local port so tests verify
 * the real listener socket closed and drained without racing against parallel workers reusing freed
 * ephemeral ports or Linux TCP self-connect.
 */
function trackBoundServers(): {
  expectClosed: (port: number) => Promise<void>
  restore: () => void
} {
  const byPort = new Map<number, TrackedForwardServer>()
  const originalCreateServer = net.createServer.bind(net)
  const spy = vi.spyOn(net, 'createServer').mockImplementation(((...args: unknown[]) => {
    const server = (originalCreateServer as (...a: unknown[]) => net.Server)(...args)
    const entry: TrackedForwardServer = {
      server,
      closed: false,
      closePromise: new Promise<void>((resolve) => {
        server.once('close', () => {
          entry.closed = true
          resolve()
        })
      }),
    }
    server.once('listening', () => {
      const addr = server.address()
      if (addr && typeof addr !== 'string' && addr.address === '127.0.0.1') {
        byPort.set(addr.port, entry)
      }
    })
    return server
  }) as typeof net.createServer)

  return {
    expectClosed: async (port: number) => {
      const tracked = byPort.get(port)
      expect(tracked).toBeDefined()
      if (!tracked!.closed) {
        await Promise.race([
          tracked!.closePromise,
          new Promise<never>((_, reject) => {
            const timer = setTimeout(
              () => reject(new Error(`Timed out waiting for 127.0.0.1:${port} listener to close`)),
              10_000,
            )
            timer.unref?.()
          }),
        ])
      }
      expect(tracked!.closed).toBe(true)
      expect(tracked!.server.listening).toBe(false)
      expect(tracked!.server.address()).toBeNull()
    },
    restore: () => {
      spy.mockRestore()
    },
  }
}

/** 启动支持 exec 与 tcpip direct-tcpip 端口转发的测试用 Mock SSH 服务端。 */
async function startMockForwardSshd(options: {
  hostKeyPem: string
  allowedUser: string
  execOutput?: string
  forwardTargets?: Map<number, number>
}): Promise<MockForwardSshd> {
  const parsedHost = sshUtils.parseKey(options.hostKeyPem)
  if (parsedHost instanceof Error || Array.isArray(parsedHost)) {
    throw new Error('Invalid test host key')
  }
  const fingerprint = formatHostKeyFingerprint(parsedHost.getPublicSSH())
  const algorithm = parsedHost.type
  const connections = new Set<Connection>()

  const server = new SshServer({ hostKeys: [options.hostKeyPem] }, (client) => {
    connections.add(client)
    client.on('error', () => {})
    client.once('close', () => {
      connections.delete(client)
    })

    client.on('authentication', (ctx) => {
      if (ctx.username === options.allowedUser && ctx.method === 'password') {
        ctx.accept()
      } else {
        ctx.reject(['password'])
      }
    })

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec) => {
          const stream = acceptExec()
          if (options.execOutput) stream.write(options.execOutput)
          stream.exit(0)
          stream.end()
        })
      })

      client.on('tcpip', (accept, reject, info) => {
        const mappedPort = options.forwardTargets?.get(info.destPort) ?? info.destPort
        const upstream = net.connect({ host: '127.0.0.1', port: mappedPort })
        upstream.once('connect', () => {
          const channel = accept()
          channel.pipe(upstream)
          upstream.pipe(channel)
          const cleanup = (): void => {
            if (!upstream.destroyed) upstream.destroy()
            try {
              channel.close()
            } catch {
              // 忽略关闭异常。
            }
          }
          channel.once('close', cleanup)
          channel.once('error', cleanup)
          upstream.once('close', cleanup)
          upstream.once('error', cleanup)
        })
        upstream.once('error', () => {
          reject()
        })
      })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo

  return {
    port,
    fingerprint,
    algorithm,
    dropAllClients: () => {
      for (const conn of [...connections]) {
        try {
          conn.end()
        } catch {
          // 忽略测试断连异常。
        }
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const conn of [...connections]) {
          try {
            conn.end()
          } catch {
            // 忽略测试关闭异常。
          }
        }
        server.close(() => resolve())
      }),
  }
}

function testCaller(sessionId: string): { sessionId: string; project: string } {
  return { sessionId, project: '/tmp/kettu-ssh-test' }
}

describe('parseRemoteListeningPortsOutput', () => {
  it('parses Linux ss -tlnp output including IPv4, IPv6, zone suffix and unprivileged rows', () => {
    const sample = [
      '__FMT_SS__',
      'State   Recv-Q Send-Q Local Address:Port   Peer Address:Port Process',
      'LISTEN  0      511    127.0.0.1:3000       0.0.0.0:*         users:(("node",pid=4120,fd=19))',
      'LISTEN  0      128    [::]:8080            [::]:*            users:(("uvicorn",pid=998,fd=7))',
      'LISTEN  0      4096   127.0.0.53%lo:53     0.0.0.0:*',
      'LISTEN  0      128    [::1]:8000           [::]:*            users:(("python3",pid=2222,fd=5))',
      'LISTEN  0      511    127.0.0.1:3000       0.0.0.0:*         users:(("node",pid=4120,fd=20))',
    ].join('\n')

    expect(parseRemoteListeningPorts(sample)).toEqual([
      { port: 53, bindAddress: '127.0.0.53', pid: null, process: '', command: '' },
      { port: 3000, bindAddress: '127.0.0.1', pid: 4120, process: 'node', command: 'node' },
      { port: 8000, bindAddress: '::1', pid: 2222, process: 'python3', command: 'python3' },
      { port: 8080, bindAddress: '::', pid: 998, process: 'uvicorn', command: 'uvicorn' },
    ])
  })

  it('parses macOS lsof output including IPv6, wildcard and escaped spaces in command names', () => {
    const sample = [
      '__FMT_LSOF__',
      'COMMAND          PID   USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
      'vite           12345 amigoer  22u  IPv4 0x1234      0t0  TCP 127.0.0.1:5173 (LISTEN)',
      'python3        23456 amigoer  10u  IPv6 0x5678      0t0  TCP [::1]:8000 (LISTEN)',
      'Code\\x20Helper 34567 amigoer  18u  IPv4 0x9999      0t0  TCP *:9229 (LISTEN)',
    ].join('\n')

    expect(parseRemoteListeningPorts(sample)).toEqual([
      { port: 5173, bindAddress: '127.0.0.1', pid: 12345, process: 'vite', command: 'vite' },
      { port: 8000, bindAddress: '::1', pid: 23456, process: 'python3', command: 'python3' },
      {
        port: 9229,
        bindAddress: '*',
        pid: 34567,
        process: 'Code Helper',
        command: 'Code Helper',
      },
    ])
  })

  it('parses Linux/BusyBox netstat -tlnp and netstat -tln output', () => {
    const sample = [
      '__FMT_NETSTAT__',
      'Active Internet connections (only servers)',
      'Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name',
      'tcp        0      0 127.0.0.1:5000          0.0.0.0:*               LISTEN      771/flask',
      'tcp6       0      0 :::8080                 :::*                    LISTEN      -',
      'tcp6       0      0 ::1:9000                :::*                    LISTEN      882/node',
    ].join('\n')

    expect(parseRemoteListeningPorts(sample)).toEqual([
      { port: 5000, bindAddress: '127.0.0.1', pid: 771, process: 'flask', command: 'flask' },
      { port: 8080, bindAddress: '::', pid: null, process: '', command: '' },
      { port: 9000, bindAddress: '::1', pid: 882, process: 'node', command: 'node' },
    ])
  })

  it('reports unsupported when remote host has none of ss, lsof, or netstat', () => {
    expect(parseRemoteListeningPortsOutput('__FMT_UNSUPPORTED__\n')).toEqual({
      ports: [],
      unsupported: true,
    })
  })
})

describe('Managed SSH port probing and local 127.0.0.1 tunnel lifecycle', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.useRealTimers()
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setupHarness(options?: {
    execOutput?: string
    verified?: boolean
    maxForwardsPerSession?: number
    maxForwardsTotal?: number
  }) {
    const hostKey = generateRsaPem()
    const backend = await startLocalHttpBackend('hello-from-remote')
    cleanups.push(() => backend.close())

    const sshd = await startMockForwardSshd({
      hostKeyPem: hostKey.privateKey,
      allowedUser: 'deploy',
      execOutput:
        options?.execOutput ??
        [
          '__FMT_SS__',
          'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
          `LISTEN 0 511 127.0.0.1:${backend.port} 0.0.0.0:* users:(("node",pid=1001,fd=12))`,
        ].join('\n'),
    })
    cleanups.push(() => sshd.close())

    const cred: SshCredentialMeta = {
      id: 'cred-1',
      name: 'test-pass',
      authType: 'managed_password',
      updatedAt: 1,
    }
    const server: ManagedSshServer = {
      id: 'srv-1',
      alias: 'dev-box',
      host: '127.0.0.1',
      port: sshd.port,
      username: 'deploy',
      groups: ['dev'],
      tier: 'standard',
      note: '',
      credentialId: cred.id,
      ...(options?.verified === false
        ? {}
        : {
            hostKey: {
              algorithm: sshd.algorithm,
              fingerprint: sshd.fingerprint,
              verifiedAt: 1,
            },
          }),
      updatedAt: 1,
    }

    const vault: SshVaultSnapshot = {
      enabled: true,
      servers: [server],
      credentials: [cred],
      plainTextSecrets: false,
    }
    const secrets: SshSecretsPush = {
      byId: { 'cred-1': { password: 'secret' } },
      plainText: false,
    }

    const audits: SshAuditRecord[] = []
    const alerts: SshAlertDraft[] = []
    const forwardSnapshots: SshPortForward[][] = []

    const servers = trackBoundServers()
    cleanups.push(() => servers.restore())

    const tools = new SshTools({
      hostName: () => 'test-mac',
      vault: () => vault,
      secrets: () => secrets,
      sessionMode: () => ({ mode: 'auto', tier: 'ask', unattended: false, agentName: 'Claude' }),
      askAccess: () => null,
      settleAccess: () => {},
      askExec: () => null,
      recordExecDirect: () => null,
      updateExec: () => {},
      askRollout: async () => ({ decision: 'stop' }),
      recordAlert: (_sid, draft) => alerts.push(draft),
      audit: (record) => audits.push(record),
      onForwardsChanged: (active) => forwardSnapshots.push(active),
      maxForwardsPerSession: options?.maxForwardsPerSession,
      maxForwardsTotal: options?.maxForwardsTotal,
    })
    cleanups.push(() => tools.disconnectAll())

    const grantRead = (sessionId: string, durationMinutes: 0 | 15 | 30 = 0) =>
      tools.leases.grant({
        sessionId,
        agentName: 'Claude',
        servers: [server],
        level: 'read',
        durationMinutes,
        approvedByDevice: 'test-mac',
      })

    const grantExec = (sessionId: string, durationMinutes: 0 | 15 | 30 = 0) =>
      tools.leases.grant({
        sessionId,
        agentName: 'Claude',
        servers: [server],
        level: 'exec',
        durationMinutes,
        approvedByDevice: 'test-mac',
      })

    return {
      tools,
      server,
      backend,
      sshd,
      audits,
      alerts,
      forwardSnapshots,
      grantRead,
      grantExec,
      expectLocalPortClosed: servers.expectClosed,
    }
  }

  it('probes remote listening ports via ssh_list_ports and enforces lease & fingerprint checks', async () => {
    const { tools, backend, audits, grantRead } = await setupHarness()

    // 未授权租约时必须拒绝。
    const denied = await tools.call(SSH_LIST_PORTS, { server: 'dev-box' }, testCaller('s1'))
    expect(denied.isError).toBe(true)

    // 获得 read 租约后可正常探测。
    grantRead('s1')
    const ok = await tools.call(SSH_LIST_PORTS, { server: 'dev-box' }, testCaller('s1'))
    expect(ok.isError).not.toBe(true)
    const data = ok.structuredContent as {
      server: string
      count: number
      ports: Array<{ port: number; process: string }>
    }
    expect(data.server).toBe('dev-box')
    expect(data.count).toBe(1)
    expect(data.ports[0]?.port).toBe(backend.port)
    expect(data.ports[0]?.process).toBe('node')
    expect(audits.some((a) => a.action === 'list_ports' && a.ok)).toBe(true)
  })

  it('rejects ssh_forward_port when the session only holds a read-only lease (#13510)', async () => {
    const { tools, backend, grantRead } = await setupHarness()
    grantRead('s-ro')

    const denied = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: backend.port },
      testCaller('s-ro'),
    )
    expect(denied.isError).toBe(true)
    expect((denied.content[0] as { text: string }).text).toContain('level "exec"')
    expect(tools.portForwards.list()).toHaveLength(0)
  })

  it('forwards remote loopback port to local 127.0.0.1, serves HTTP preview, reuses idempotently and isolates sessions', async () => {
    const { tools, backend, audits, forwardSnapshots, grantExec, expectLocalPortClosed } =
      await setupHarness()
    grantExec('s1')
    grantExec('s2')

    const res = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: backend.port },
      testCaller('s1'),
    )
    expect(res.isError).not.toBe(true)
    const info = res.structuredContent as unknown as SshPortForward & { reused: boolean }
    expect(info.localHost).toBe('127.0.0.1')
    expect(info.remoteHost).toBe('127.0.0.1')
    expect(info.previewUrl).toBe(`http://127.0.0.1:${info.localPort}`)
    expect(info.reused).toBe(false)

    // 真实通过本地 127.0.0.1 隧道请求远端 HTTP 服务。
    const body = await httpGetText(`${info.previewUrl}/health`)
    expect(body).toBe('hello-from-remote:/health')

    // 单轮回复结束 abortTurn 不应中断活跃预览隧道。
    tools.abortTurn('s1')
    expect(await httpGetText(`${info.previewUrl}/after-turn`)).toBe('hello-from-remote:/after-turn')

    // 同一会话重复转发相同远端端口直接幂等复用。
    const reused = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: backend.port },
      testCaller('s1'),
    )
    expect((reused.structuredContent as { reused?: boolean; id?: string }).reused).toBe(true)
    expect((reused.structuredContent as { id?: string }).id).toBe(info.id)

    // 其他会话调用 ssh_stop_forward 无法列出或越权关闭 s1 的隧道。
    const s2List = await tools.call(SSH_STOP_FORWARD, {}, testCaller('s2'))
    expect((s2List.structuredContent as { count: number }).count).toBe(0)
    const s2Stop = await tools.call(SSH_STOP_FORWARD, { id: info.id }, testCaller('s2'))
    expect((s2Stop.structuredContent as { stopped: boolean }).stopped).toBe(false)
    expect(tools.portForwards.list('s1')).toHaveLength(1)

    // s1 自己调用 ssh_stop_forward 列出并关闭隧道，本地监听端口应立即释放。
    const s1List = await tools.call(SSH_STOP_FORWARD, {}, testCaller('s1'))
    expect((s1List.structuredContent as { count: number }).count).toBe(1)

    const s1Stop = await tools.call(SSH_STOP_FORWARD, { id: info.id }, testCaller('s1'))
    expect((s1Stop.structuredContent as { stopped: boolean }).stopped).toBe(true)
    expect(tools.portForwards.list()).toHaveLength(0)
    expect(forwardSnapshots.at(-1)).toEqual([])
    await expectLocalPortClosed(info.localPort)
    expect(audits.some((a) => a.action === 'port_forward' && a.summary.includes('Started'))).toBe(
      true,
    )
  })

  it('blocks non-loopback remoteHost to prevent internal network pivoting and rejects privileged localPort', async () => {
    const { tools, backend, audits, grantExec } = await setupHarness()
    grantExec('s1')

    for (const remoteHost of ['10.0.0.8', '169.254.169.254', '0.0.0.0', 'internal.corp']) {
      const blocked = await tools.call(
        SSH_FORWARD_PORT,
        { server: 'dev-box', remotePort: backend.port, remoteHost },
        testCaller('s1'),
      )
      expect(blocked.isError).toBe(true)
      expect((blocked.structuredContent as { code?: string }).code).toBe('non_loopback')
    }

    expect(tools.portForwards.list()).toHaveLength(0)
    expect(audits.filter((a) => a.action === 'blocked')).toHaveLength(4)

    // 禁止绑定特权本地端口（< 1024）。
    const privPort = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: backend.port, localPort: 80 },
      testCaller('s1'),
    )
    expect(privPort.isError).toBe(true)
    expect((privPort.structuredContent as { code?: string }).code).toBe('invalid_port')
  })

  it('enforces per-session and global concurrent tunnel limits', async () => {
    const { tools, grantExec } = await setupHarness({
      maxForwardsPerSession: 2,
      maxForwardsTotal: 3,
    })
    grantExec('s1')
    grantExec('s2')

    const f1 = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: 3001 },
      testCaller('s1'),
    )
    const f2 = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: 3002 },
      testCaller('s1'),
    )
    expect(f1.isError).not.toBe(true)
    expect(f2.isError).not.toBe(true)

    // 超过单会话上限（2）。
    const f3 = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: 3003 },
      testCaller('s1'),
    )
    expect(f3.isError).toBe(true)
    expect((f3.structuredContent as { code?: string }).code).toBe('limit_reached')

    // s2 可以开第 3 条（命中全局上限 3），再开第 4 条被全局上限拦截。
    const f4 = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: 3004 },
      testCaller('s2'),
    )
    expect(f4.isError).not.toBe(true)
    const f5 = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: 3005 },
      testCaller('s2'),
    )
    expect(f5.isError).toBe(true)
    expect((f5.structuredContent as { code?: string }).code).toBe('limit_reached')
  })

  it('auto-reclaims tunnels on lease revocation, session cleanup, remote disconnect and disconnectAll', async () => {
    const { tools, backend, sshd, grantExec, expectLocalPortClosed } = await setupHarness()

    // 1. 租约手动撤销联动回收。
    const lease1 = grantExec('s1')
    const r1 = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: backend.port },
      testCaller('s1'),
    )
    const port1 = (r1.structuredContent as { localPort: number }).localPort
    tools.leases.revoke(lease1.id)
    expect(tools.portForwards.list('s1')).toHaveLength(0)
    await expectLocalPortClosed(port1)

    // 2. 会话关闭 cleanupSession 联动回收（不影响其他会话）。
    grantExec('s2')
    grantExec('s3')
    const r2 = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: backend.port },
      testCaller('s2'),
    )
    const r3 = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: backend.port },
      testCaller('s3'),
    )
    const port2 = (r2.structuredContent as { localPort: number }).localPort
    const port3 = (r3.structuredContent as { localPort: number }).localPort
    tools.cleanupSession('s2')
    expect(tools.portForwards.list('s2')).toHaveLength(0)
    expect(tools.portForwards.list('s3')).toHaveLength(1)
    await expectLocalPortClosed(port2)

    // 3. 远端 SSH 服务端断开连接联动回收。
    sshd.dropAllClients()
    await vi.waitFor(
      () => {
        expect(tools.portForwards.list('s3')).toHaveLength(0)
      },
      { timeout: 10_000 },
    )
    await expectLocalPortClosed(port3)

    // 4. disconnectAll 联动全量回收。
    grantExec('s4')
    const r4 = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: backend.port },
      testCaller('s4'),
    )
    const port4 = (r4.structuredContent as { localPort: number }).localPort
    tools.disconnectAll()
    expect(tools.portForwards.list()).toHaveLength(0)
    await expectLocalPortClosed(port4)
  })

  it('auto-reclaims tunnels when the SSH lease expires automatically', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { tools, backend, grantExec, expectLocalPortClosed } = await setupHarness()

    grantExec('s-expire', 15)
    const res = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: backend.port },
      testCaller('s-expire'),
    )
    expect(res.isError).not.toBe(true)
    const localPort = (res.structuredContent as { localPort: number }).localPort
    expect(tools.portForwards.list('s-expire')).toHaveLength(1)

    // 快进 15 分钟触发租约到期自动回收。
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 500)
    expect(tools.portForwards.list('s-expire')).toHaveLength(0)
    await expectLocalPortClosed(localPort)
  })

  it('refuses forwarding on unverified servers and records an unverified_host alert', async () => {
    const { tools, backend, alerts, grantExec } = await setupHarness({ verified: false })
    grantExec('s1')

    const res = await tools.call(
      SSH_FORWARD_PORT,
      { server: 'dev-box', remotePort: backend.port },
      testCaller('s1'),
    )
    expect(res.isError).toBe(true)
    expect((res.structuredContent as { status?: string }).status).toBe('unverified_host')
    expect(alerts.some((a) => a.alertKind === 'unverified_host' && a.alias === 'dev-box')).toBe(
      true,
    )
  })
})
