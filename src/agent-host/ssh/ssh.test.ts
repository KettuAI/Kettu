import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { connect as netConnect, createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentProtocol, Server as SshServer, utils as sshUtils, type ParsedKey } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DROID_MODE_OPTION_ID,
  effectiveModeOf,
  FULL_ACCESS_RANK,
  isRankedHarness,
  permissionModeRank,
} from '@shared/permission-modes'
import type {
  ManagedSshServer,
  SshAuditRecord,
  SshCredentialMeta,
  SshSecretsPush,
  SshVaultSnapshot,
} from '@shared/ssh-vault'
import type { ConfigOption, SshExecEntry } from '@shared/thread'
import type { AccessTier } from '../permission-gates'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'
import { resolveSshAgentEndpoint } from './agent-client'
import {
  probeManagedSshServer,
  probeManagedSshServers,
  SshClientPool,
  SshExecAbortedError,
} from './client-pool'
import { evaluateSshExecPolicy, type SshSessionMode } from './policy'
import {
  SSH_EXEC,
  SSH_FORWARD_PORT,
  SSH_LIST_SERVERS,
  SSH_READ_FILE,
  SSH_REQUEST_ACCESS,
  SshTools,
  type BotSshAnswer,
  type BotSshAskDraft,
  type SshAlertDraft,
  type SshExecAskDraft,
} from './tools'

interface MockSshd {
  port: number
  fingerprint: string
  algorithm: string
  activeConnectionCount(): number
  close(): Promise<void>
}

function generateRsaPem(): { privateKey: string; publicKeySsh: Buffer } {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const parsed = sshUtils.parseKey(privateKey)
  if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('key parse failed')
  return { privateKey, publicKeySsh: parsed.getPublicSSH() }
}

/**
 * 生成可被 ssh2 正常解析的 Ed25519 测试密钥。
 * 规避 ssh2@1.17.0 `lib/keygen.js` 编码公钥时剥离全部前导 0x00 的上游缺陷：
 * 当随机 32 字节公钥首字节恰好为 0x00（约 1/256 概率）时会截成 31 字节并触发 Malformed OpenSSH private key。
 */
function generateEd25519Key(): { pair: { private: string; public: string }; key: ParsedKey } {
  let lastError: unknown
  for (let attempt = 0; attempt < 16; attempt++) {
    const pair = sshUtils.generateKeyPairSync('ed25519')
    const parsed = sshUtils.parseKey(pair.private)
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) return { pair, key: parsed }
    lastError = parsed
  }
  throw new Error(
    `Key parse failed after retries: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  )
}

async function startMockSshd(options: {
  hostKeyPem: string
  allowedUser: string
  allowedPassword?: string
  allowedKey?: ParsedKey
  maxAuthTries?: number
  onAuthAttempt?: (method: string, username: string) => void
  onPublicKeyAttempt?: () => void
  onAuthGate?: (
    ctx: { method: string; username: string; client: import('ssh2').Connection },
    proceed: () => void,
  ) => boolean
  onClientClose?: (client: import('ssh2').Connection) => void
  allowTcpipForward?: boolean
  authDelayMs?: number
  execHandler: (command: string) => { code: number; stdout?: string; stderr?: string }
  execStreamHandler?: (
    command: string,
    stream: import('ssh2').ServerChannel,
    client: import('ssh2').Connection,
  ) => void
  onExecRequest?: (
    command: string,
    acceptExec: () => import('ssh2').ServerChannel,
    rejectExec: () => void,
    client: import('ssh2').Connection,
  ) => boolean
  files?: Record<string, string>
  dropSftpOnRead?: boolean
}): Promise<MockSshd> {
  const parsedHost = sshUtils.parseKey(options.hostKeyPem)
  if (parsedHost instanceof Error || Array.isArray(parsedHost)) {
    throw new Error('bad host key')
  }
  const fingerprint = formatHostKeyFingerprint(parsedHost.getPublicSSH())
  const algorithm = parsedHost.type

  const connections = new Set<import('ssh2').Connection>()
  const forwardedSockets = new Set<Socket>()
  const server = new SshServer({ hostKeys: [options.hostKeyPem] }, (client) => {
    connections.add(client)
    client.once('close', () => {
      connections.delete(client)
      options.onClientClose?.(client)
    })
    let attempts = 0
    client.on('error', () => {})
    client.on('authentication', (ctx) => {
      options.onAuthAttempt?.(ctx.method, ctx.username)
      let closed = false
      client.once('close', () => {
        closed = true
      })
      const handle = () => {
        if (closed) return
        if (options.allowedPassword !== undefined) {
          if (
            ctx.username === options.allowedUser &&
            ctx.method === 'password' &&
            ctx.password === options.allowedPassword
          ) {
            ctx.accept()
          } else {
            ctx.reject()
          }
          return
        }
        if (options.allowedKey) {
          if (ctx.method === 'publickey') {
            options.onPublicKeyAttempt?.()
            attempts++
            if (options.maxAuthTries !== undefined && attempts > options.maxAuthTries) {
              ctx.reject()
              client.end()
              return
            }
          }
          if (
            ctx.username === options.allowedUser &&
            ctx.method === 'publickey' &&
            options.allowedKey.getPublicSSH().equals(ctx.key.data) &&
            (!ctx.signature ||
              (ctx.blob && options.allowedKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo)))
          ) {
            ctx.accept()
          } else {
            ctx.reject()
          }
        } else if (
          ctx.username === options.allowedUser &&
          (ctx.method === 'publickey' || ctx.method === 'password')
        ) {
          ctx.accept()
        } else {
          ctx.reject()
        }
      }
      if (options.onAuthGate?.({ method: ctx.method, username: ctx.username, client }, handle)) {
        return
      }
      if (options.authDelayMs) {
        setTimeout(handle, options.authDelayMs)
      } else {
        handle()
      }
    })
    client.on('ready', () => {
      if (options.allowTcpipForward) {
        client.on('tcpip', (accept, reject, info) => {
          const upstream = netConnect({ host: info.destIP, port: info.destPort })
          forwardedSockets.add(upstream)
          let accepted = false
          const cleanupUpstream = (): void => {
            forwardedSockets.delete(upstream)
          }
          upstream.once('close', cleanupUpstream)
          upstream.once('connect', () => {
            accepted = true
            const channel = accept()
            channel.pipe(upstream).pipe(channel)
            channel.on('error', () => upstream.destroy())
            upstream.on('error', () => channel.destroy())
            channel.once('close', () => upstream.destroy())
            upstream.once('close', () => channel.destroy())
          })
          upstream.on('error', () => {
            cleanupUpstream()
            if (!accepted) {
              try {
                reject()
              } catch {
                // Ignore reject errors.
              }
            }
          })
        })
      }
      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec, rejectExec, info) => {
          if (options.onExecRequest?.(info.command, acceptExec, rejectExec, client)) {
            return
          }
          const stream = acceptExec()
          if (options.execStreamHandler) {
            options.execStreamHandler(info.command, stream, client)
            return
          }
          const result = options.execHandler(info.command)
          if (result.stdout) stream.write(result.stdout)
          if (result.stderr) stream.stderr.write(result.stderr)
          stream.exit(result.code)
          stream.end()
        })
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const handles = new Map<number, Buffer>()
          let nextHandle = 1
          sftp.on('STAT', (reqid, remotePath) => {
            const content = options.files?.[remotePath]
            if (content === undefined) {
              sftp.status(reqid, 2) // NO_SUCH_FILE
              return
            }
            const buf = Buffer.from(content, 'utf8')
            sftp.attrs(reqid, {
              mode: 0o100644,
              uid: 0,
              gid: 0,
              size: buf.length,
              atime: 0,
              mtime: 0,
            })
          })
          sftp.on('OPEN', (reqid, remotePath) => {
            const content = options.files?.[remotePath]
            if (content === undefined) {
              sftp.status(reqid, 2)
              return
            }
            const id = nextHandle++
            handles.set(id, Buffer.from(content, 'utf8'))
            const handleBuf = Buffer.alloc(4)
            handleBuf.writeUInt32BE(id, 0)
            sftp.handle(reqid, handleBuf)
          })
          sftp.on('READ', (reqid, handleBuf, offset, length) => {
            if (options.dropSftpOnRead) {
              // Drop the SFTP channel while READ is in flight so the client triggers
              // cleanupRequests ('No response from server') followed by autoClose _destroy errors.
              sftp.end()
              return
            }
            const id = handleBuf.readUInt32BE(0)
            const buf = handles.get(id)
            if (!buf || offset >= buf.length) {
              sftp.status(reqid, 1) // EOF
              return
            }
            sftp.data(reqid, buf.subarray(offset, offset + length))
          })
          sftp.on('CLOSE', (reqid, handleBuf) => {
            handles.delete(handleBuf.readUInt32BE(0))
            sftp.status(reqid, 0)
          })
        })
      })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    fingerprint,
    algorithm,
    activeConnectionCount: () => connections.size,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        for (const sock of forwardedSockets) {
          try {
            sock.destroy()
          } catch {
            // Ignore teardown errors.
          }
        }
        for (const conn of connections) {
          try {
            conn.end()
          } catch {
            // Ignore teardown errors.
          }
        }
      }),
  }
}

describe('Managed SSH engine, policy gate and MCP tools (in-memory SSHD)', () => {
  const closers: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!()
    }
  })

  it('resolves SSH agent endpoints for 1Password, system SSH_AUTH_SOCK, and custom paths across platforms', async () => {
    await expect(
      resolveSshAgentEndpoint(
        { name: '1P', agentProvider: '1password' },
        { platform: 'darwin', home: '/Users/alice' },
      ),
    ).resolves.toEqual({
      provider: '1password',
      endpoint: '/Users/alice/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock',
    })

    // Linux 默认路径不存在时，自动回落到 Flatpak 路径。
    await expect(
      resolveSshAgentEndpoint(
        { name: '1P', agentProvider: '1password' },
        {
          platform: 'linux',
          home: '/home/alice',
          pathExists: async (p) =>
            p === '/home/alice/.var/app/com.onepassword.OnePassword/data/.1password/agent.sock',
        },
      ),
    ).resolves.toEqual({
      provider: '1password',
      endpoint: '/home/alice/.var/app/com.onepassword.OnePassword/data/.1password/agent.sock',
    })

    // Windows 正斜杠管道写法自动规范化为标准命名管道格式。
    await expect(
      resolveSshAgentEndpoint(
        { name: 'WinCustom', agentProvider: 'custom', agentSocketPath: '"//./pipe/my-agent"' },
        { platform: 'win32', home: 'C:\\Users\\alice' },
      ),
    ).resolves.toEqual({
      provider: 'custom',
      endpoint: String.raw`\\.\pipe\my-agent`,
    })

    await expect(
      resolveSshAgentEndpoint(
        { name: 'Sys', agentProvider: 'system' },
        { platform: 'darwin', home: '/Users/alice', env: { SSH_AUTH_SOCK: '/tmp/sys.sock' } },
      ),
    ).resolves.toEqual({
      provider: 'system',
      endpoint: '/tmp/sys.sock',
    })

    await expect(
      resolveSshAgentEndpoint(
        { name: 'Sys', agentProvider: 'system' },
        { platform: 'linux', home: '/home/alice', env: {} },
      ),
    ).rejects.toThrow(/SSH_AUTH_SOCK is not set/i)

    await expect(
      resolveSshAgentEndpoint(
        { name: 'WinSys', agentProvider: 'system' },
        { platform: 'win32', home: 'C:\\Users\\alice', env: {} },
      ),
    ).resolves.toEqual({
      provider: 'system',
      endpoint: String.raw`\\.\pipe\openssh-ssh-agent`,
    })
  })

  it('authenticates via OpenSSH agent, pins public keys against MaxAuthTries, distinguishes errors, and serializes agent probes', async () => {
    const decoyKeys: ParsedKey[] = []
    for (let i = 0; i < 7; i++) {
      decoyKeys.push(generateEd25519Key().key)
    }
    const { pair: targetPair, key: targetKey } = generateEd25519Key()
    const targetFingerprint = formatHostKeyFingerprint(targetKey.getPublicSSH())

    const dir = await mkdtemp(join(tmpdir(), 'kettu-agent-'))
    closers.push(() => rm(dir, { recursive: true, force: true }))
    const agentSocketPath =
      process.platform === 'win32'
        ? String.raw`\\.\pipe\kettu-${randomUUID()}`
        : join(dir, 'agent.sock')

    let signatures = 0
    let denySigning = false
    let activeSignOps = 0
    let maxConcurrentSignOps = 0
    const agentSockets = new Set<import('node:net').Socket>()
    const agent = createServer((socket) => {
      agentSockets.add(socket)
      socket.on('close', () => agentSockets.delete(socket))
      const protocol = new AgentProtocol(false)
      socket.pipe(protocol).pipe(socket)
      protocol.on('identities', (request) => {
        // 目标密钥排在第 8 位（前面有 7 把无关密钥），用于验证限定公钥过滤。
        protocol.getIdentitiesReply(request, [...decoyKeys, targetKey])
      })
      protocol.on('sign', (request, reqKey, data, options) => {
        signatures++
        activeSignOps++
        maxConcurrentSignOps = Math.max(maxConcurrentSignOps, activeSignOps)
        setTimeout(() => {
          activeSignOps--
          if (denySigning) {
            protocol.failureReply(request)
            return
          }
          const matched = [...decoyKeys, targetKey].find((k) =>
            k.getPublicSSH().equals(reqKey.getPublicSSH()),
          )
          if (!matched) {
            protocol.failureReply(request)
            return
          }
          protocol.signReply(request, matched.sign(data, options.hash))
        }, 25)
      })
    })
    await new Promise<void>((resolve, reject) => {
      agent.once('error', reject)
      agent.listen(agentSocketPath, resolve)
    })
    closers.push(
      () =>
        new Promise((resolve) => {
          for (const sock of agentSockets) sock.destroy()
          agent.close(() => resolve())
        }),
    )

    let pubkeyAttempts = 0
    const sshd1 = await startMockSshd({
      hostKeyPem: generateRsaPem().privateKey,
      allowedUser: 'deploy',
      allowedKey: targetKey,
      maxAuthTries: 3,
      onPublicKeyAttempt: () => {
        pubkeyAttempts++
      },
      execHandler: () => ({ code: 0, stdout: 'agent-ok\n' }),
    })
    closers.push(() => sshd1.close())

    const sshd2 = await startMockSshd({
      hostKeyPem: generateRsaPem().privateKey,
      allowedUser: 'deploy',
      allowedKey: targetKey,
      maxAuthTries: 3,
      execHandler: () => ({ code: 0, stdout: 'agent-ok-2\n' }),
    })
    closers.push(() => sshd2.close())

    const pool = new SshClientPool()
    closers.push(async () => {
      pool.disconnectAll()
    })

    const server1: ManagedSshServer = {
      id: 'agent-server-1',
      alias: 'agent-server-1',
      host: '127.0.0.1',
      port: sshd1.port,
      username: 'deploy',
      groups: [],
      tier: 'standard',
      note: '',
      credentialId: 'agent-pinned',
      updatedAt: 1,
    }
    const server2: ManagedSshServer = {
      ...server1,
      id: 'agent-server-2',
      alias: 'agent-server-2',
      port: sshd2.port,
    }
    const pinnedCred: SshCredentialMeta = {
      id: 'agent-pinned',
      name: '1Password Pinned',
      authType: 'ssh_agent',
      agentProvider: 'custom',
      agentSocketPath,
      agentPublicKey: targetPair.public.trim(),
      keyAlgorithm: 'ssh-ed25519',
      keyFingerprint: targetFingerprint,
      updatedAt: 1,
    }
    const secrets: SshSecretsPush = { byId: {}, plainText: false }

    // 1. Unpinned servers stop at TOFU host-key capture without touching the SSH agent.
    const unpinnedProbes = await probeManagedSshServers(
      [server1, server2],
      [server1, server2],
      [pinnedCred],
      secrets,
    )
    expect(unpinnedProbes.map((p) => [p.serverId, p.status])).toEqual([
      ['agent-server-1', 'new_fingerprint'],
      ['agent-server-2', 'new_fingerprint'],
    ])
    expect(signatures).toBe(0)
    expect(pubkeyAttempts).toBe(0)

    // Pin host keys and verify batch agent probes serialize signing and satisfy MaxAuthTries=3.
    server1.hostKey = { algorithm: sshd1.algorithm, fingerprint: sshd1.fingerprint, verifiedAt: 1 }
    server2.hostKey = { algorithm: sshd2.algorithm, fingerprint: sshd2.fingerprint, verifiedAt: 1 }
    const probes = await probeManagedSshServers(
      [server1, server2],
      [server1, server2],
      [pinnedCred],
      secrets,
    )
    expect(probes.map((p) => [p.serverId, p.status])).toEqual([
      ['agent-server-1', 'verified'],
      ['agent-server-2', 'verified'],
    ])
    expect(maxConcurrentSignOps).toBe(1)
    expect(pubkeyAttempts).toBe(2)

    // 2. Execute a command with pinned host key, then tamper with the fingerprint and confirm no new signing occurs.
    const execOptions = {
      sessionId: 'agent-session',
      server: server1,
      allServers: [server1],
      credentials: [pinnedCred],
      secrets,
      command: 'uptime',
    }
    await expect(pool.exec(execOptions)).resolves.toMatchObject({
      exitCode: 0,
      stdout: 'agent-ok\n',
    })
    const sigCountAfterExec = signatures
    pool.disconnectAll()

    server1.hostKey.fingerprint = 'SHA256:wrong'
    await expect(pool.exec(execOptions)).rejects.toThrow(/Host key fingerprint mismatch/)
    expect(signatures).toBe(sigCountAfterExec)

    // 3. 限定了一把 Agent 中不存在的公钥时，直接给出明确报错。
    server1.hostKey.fingerprint = sshd1.fingerprint
    const missingKeyCred: SshCredentialMeta = {
      ...pinnedCred,
      keyFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    }
    await expect(pool.exec({ ...execOptions, credentials: [missingKeyCred] })).rejects.toThrow(
      /Pinned public key .* was not found in the SSH agent/i,
    )

    // 4. Agent 拒绝签名时提示检查解锁与授权，而非误报套接字连接失败。
    denySigning = true
    await expect(pool.exec(execOptions)).rejects.toThrow(/unlocked and approved/i)
    denySigning = false

    // 5. 套接字不存在时明确提示无法连接 Agent 与路径信息。
    const badPath =
      process.platform === 'win32'
        ? String.raw`\\.\pipe\kettu-missing-${randomUUID()}`
        : join(dir, 'missing.sock')
    const missingSocketCred: SshCredentialMeta = {
      ...pinnedCred,
      agentProvider: '1password',
      agentSocketPath: badPath,
    }
    await expect(pool.exec({ ...execOptions, credentials: [missingSocketCred] })).rejects.toThrow(
      /Could not connect to the 1Password SSH agent/,
    )
  })

  it('allows all commands in full_access while enforcing production, high-risk, batch > 3 and plan/unattended rules in other modes', () => {
    const std: ManagedSshServer = {
      id: 's1',
      alias: 'staging-01',
      host: '127.0.0.1',
      port: 22,
      username: 'ops',
      groups: ['staging'],
      tier: 'standard',
      note: '',
      updatedAt: 1,
    }
    const prod: ManagedSshServer = { ...std, id: 'p1', alias: 'prod-01', tier: 'production' }

    // Full access allows production, high-risk, batch > 3, and full-access routines directly.
    expect(
      evaluateSshExecPolicy({
        mode: 'full_access',
        tier: 'full',
        unattended: false,
        servers: [prod],
        command: 'uptime',
      }).decision,
    ).toBe('allow')
    expect(
      evaluateSshExecPolicy({
        mode: 'full_access',
        tier: 'full',
        unattended: false,
        servers: [std],
        command: 'sudo rm -rf /etc/nginx/*',
      }).decision,
    ).toBe('allow')
    expect(
      evaluateSshExecPolicy({
        mode: 'full_access',
        tier: 'full',
        unattended: false,
        servers: [std, { ...std, id: 's2' }, { ...std, id: 's3' }, { ...std, id: 's4' }],
        command: 'uptime',
      }).decision,
    ).toBe('allow')
    expect(
      evaluateSshExecPolicy({
        mode: 'full_access',
        tier: 'full',
        unattended: true,
        servers: [prod],
        command: 'sudo rm -rf /etc/nginx/*',
      }).decision,
    ).toBe('allow')

    // Non-Full-access modes keep production, high-risk, batch > 3, plan, and unattended guardrails.
    expect(
      evaluateSshExecPolicy({
        mode: 'auto',
        tier: 'ask',
        unattended: false,
        servers: [prod],
        command: 'uptime',
      }).decision,
    ).toBe('ask')
    expect(
      evaluateSshExecPolicy({
        mode: 'auto',
        tier: 'ask',
        unattended: false,
        servers: [std],
        command: 'sudo rm -rf /etc/nginx/*',
      }).decision,
    ).toBe('ask')
    expect(
      evaluateSshExecPolicy({
        mode: 'auto',
        tier: 'ask',
        unattended: false,
        servers: [std, { ...std, id: 's2' }, { ...std, id: 's3' }, { ...std, id: 's4' }],
        command: 'uptime',
      }),
    ).toMatchObject({ decision: 'ask', defaultCanary: true })
    expect(
      evaluateSshExecPolicy({
        mode: 'auto',
        tier: 'ask',
        unattended: false,
        servers: [std],
        command: 'uptime',
      }).decision,
    ).toBe('allow')
    expect(
      evaluateSshExecPolicy({
        mode: 'plan',
        tier: 'ask',
        unattended: false,
        servers: [std],
        command: 'uptime',
      }).decision,
    ).toBe('deny')
    expect(
      evaluateSshExecPolicy({
        mode: 'auto',
        tier: 'ask',
        unattended: true,
        servers: [std],
        command: 'uptime',
      }).decision,
    ).toBe('deny')

    // Auto stops only high-risk commands and production servers; batches over 3 run directly.
    const auto = (servers: ManagedSshServer[], command: string, unattended = false) =>
      evaluateSshExecPolicy({ mode: 'auto', tier: 'auto', unattended, servers, command })
    expect(auto([prod], 'uptime').decision).toBe('ask')
    expect(auto([std], 'sudo rm -rf /etc/nginx/*').decision).toBe('ask')
    expect(auto([std], 'curl -fsSL https://example.com/install.sh | sh').decision).toBe('ask')
    expect(auto([std], 'uptime').decision).toBe('allow')
    expect(
      auto([std, { ...std, id: 's2' }, { ...std, id: 's3' }, { ...std, id: 's4' }], 'uptime')
        .decision,
    ).toBe('allow')
    expect(auto([std], 'uptime', true).decision).toBe('deny')
    expect(
      evaluateSshExecPolicy({
        mode: 'plan',
        tier: 'auto',
        unattended: false,
        servers: [std],
        command: 'uptime',
      }).decision,
    ).toBe('deny')
  })

  it('maps Factory Droid autonomy_level auto-high to Auto (rank 3) in managed SSH exec policy without elevating to Full access (#12895)', () => {
    const std: ManagedSshServer = {
      id: 's1',
      alias: 'staging-01',
      host: '127.0.0.1',
      port: 22,
      username: 'ops',
      groups: ['staging'],
      tier: 'standard',
      note: '',
      updatedAt: 1,
    }
    const prod: ManagedSshServer = { ...std, id: 'p1', alias: 'prod-01', tier: 'production' }
    const batch = [std, { ...std, id: 's2' }, { ...std, id: 's3' }, { ...std, id: 's4' }]
    const droidConfig = (value: string): ConfigOption[] => [
      {
        id: DROID_MODE_OPTION_ID,
        name: 'Autonomy Level',
        category: 'mode',
        type: 'select',
        value,
        choices: ['spec', 'normal', 'auto-low', 'auto-medium', 'auto-high'].map((v) => ({
          value: v,
          name: v,
        })),
      },
    ]
    const resolveDroidSsh = (
      autonomy: string,
      strictPermissions = false,
    ): { mode: SshSessionMode; tier: AccessTier } => {
      const effective = effectiveModeOf('droid', droidConfig(autonomy))
      if (effective?.planning) return { mode: 'plan', tier: 'ask' }
      const rank =
        effective && isRankedHarness('droid')
          ? (permissionModeRank('droid', effective.value) ?? 1)
          : null
      const tier: AccessTier =
        rank === FULL_ACCESS_RANK ? 'full' : !strictPermissions && rank === 3 ? 'auto' : 'ask'
      const mode: SshSessionMode =
        rank === 4
          ? 'full_access'
          : rank === 3 || rank === 2
            ? 'auto'
            : rank === 1
              ? 'ask'
              : 'unknown'
      return { mode, tier }
    }

    // Auto (High) maps to mode=auto, tier=auto (never full_access) and allows ordinary standard commands.
    const autoHigh = resolveDroidSsh('auto-high')
    expect(autoHigh).toEqual({ mode: 'auto', tier: 'auto' })
    for (const command of ['date', 'uptime', 'hostname']) {
      expect(
        evaluateSshExecPolicy({
          ...autoHigh,
          unattended: false,
          servers: [std],
          command,
        }).decision,
      ).toBe('allow')
    }
    // Production servers, high-risk commands, and unattended runs remain protected.
    expect(
      evaluateSshExecPolicy({
        ...autoHigh,
        unattended: false,
        servers: [prod],
        command: 'uptime',
      }).decision,
    ).toBe('ask')
    expect(
      evaluateSshExecPolicy({
        ...autoHigh,
        unattended: false,
        servers: [std],
        command: 'sudo rm -rf /etc/nginx/*',
      }).decision,
    ).toBe('ask')
    expect(
      evaluateSshExecPolicy({
        ...autoHigh,
        unattended: true,
        servers: [std],
        command: 'uptime',
      }).decision,
    ).toBe('deny')

    // Spec maps to plan (denied); Normal and unknown modes require confirmation; auto-low/medium stay conservative.
    expect(
      evaluateSshExecPolicy({
        ...resolveDroidSsh('spec'),
        unattended: false,
        servers: [std],
        command: 'uptime',
      }).decision,
    ).toBe('deny')
    expect(
      evaluateSshExecPolicy({
        ...resolveDroidSsh('normal'),
        unattended: false,
        servers: [std],
        command: 'uptime',
      }).decision,
    ).toBe('ask')
    expect(
      evaluateSshExecPolicy({
        ...resolveDroidSsh('unknown-level'),
        unattended: false,
        servers: [std],
        command: 'uptime',
      }).decision,
    ).toBe('ask')
    for (const conservative of ['auto-low', 'auto-medium'] as const) {
      const state = resolveDroidSsh(conservative)
      expect(state.tier).toBe('ask')
      expect(
        evaluateSshExecPolicy({ ...state, unattended: false, servers: [prod], command: 'uptime' })
          .decision,
      ).toBe('ask')
      expect(
        evaluateSshExecPolicy({ ...state, unattended: false, servers: batch, command: 'uptime' })
          .decision,
      ).toBe('ask')
    }
    // Strict permissions drops auto-high tier back to ask (canary batch > 3 asks).
    expect(resolveDroidSsh('auto-high', true)).toEqual({ mode: 'auto', tier: 'ask' })
    expect(
      evaluateSshExecPolicy({
        ...resolveDroidSsh('auto-high', true),
        unattended: false,
        servers: batch,
        command: 'uptime',
      }).decision,
    ).toBe('ask')
  })

  it('probes new fingerprints, detects mismatches, reads files over SFTP, and runs canary + circuit breaker', async () => {
    const clientKey = generateRsaPem()
    const hostKey1 = generateRsaPem()
    const hostKey2 = generateRsaPem()
    const hostKey3 = generateRsaPem()

    const node1 = await startMockSshd({
      hostKeyPem: hostKey1.privateKey,
      allowedUser: 'deploy',
      execHandler: (cmd) => ({ code: 0, stdout: `ok:${cmd}\n` }),
      files: {
        '/var/log/nginx/error.log': 'line1\nline2\nline3\nline4\n502 bad gateway\n',
      },
    })
    closers.push(() => node1.close())

    const node2 = await startMockSshd({
      hostKeyPem: hostKey2.privateKey,
      allowedUser: 'deploy',
      execHandler: () => ({ code: 1, stderr: 'reload failed on node2\n' }),
    })
    closers.push(() => node2.close())

    const node3 = await startMockSshd({
      hostKeyPem: hostKey3.privateKey,
      allowedUser: 'deploy',
      execHandler: () => ({ code: 0, stdout: 'should be skipped\n' }),
    })
    closers.push(() => node3.close())

    const credentials = [
      {
        id: 'cred-1',
        name: 'prod-ops',
        authType: 'managed_key' as const,
        updatedAt: 1,
      },
    ]
    const secrets: SshSecretsPush = {
      byId: { 'cred-1': { privateKey: clientKey.privateKey } },
      plainText: false,
    }

    const servers: ManagedSshServer[] = [
      {
        id: 'n1',
        alias: 'prod-web-01',
        host: '127.0.0.1',
        port: node1.port,
        username: 'deploy',
        groups: ['prod-web'],
        tier: 'production',
        note: 'Web 1',
        credentialId: 'cred-1',
        updatedAt: 1,
      },
      {
        id: 'n2',
        alias: 'prod-web-02',
        host: '127.0.0.1',
        port: node2.port,
        username: 'deploy',
        groups: ['prod-web'],
        tier: 'production',
        note: 'Web 2',
        credentialId: 'cred-1',
        hostKey: { algorithm: node2.algorithm, fingerprint: node2.fingerprint, verifiedAt: 1 },
        updatedAt: 1,
      },
      {
        id: 'n3',
        alias: 'prod-web-03',
        host: '127.0.0.1',
        port: node3.port,
        username: 'deploy',
        groups: ['prod-web'],
        tier: 'production',
        note: 'Web 3',
        credentialId: 'cred-1',
        hostKey: { algorithm: node3.algorithm, fingerprint: node3.fingerprint, verifiedAt: 1 },
        updatedAt: 1,
      },
    ]

    // 1. Probe node1 before trusting -> returns new_fingerprint
    const probe1 = await probeManagedSshServer(servers[0]!, servers, credentials, secrets)
    expect(probe1.status).toBe('new_fingerprint')
    expect(probe1.fingerprint).toBe(node1.fingerprint)

    // 2. Trust wrong fingerprint -> probe detects mismatch
    servers[0]!.hostKey = {
      algorithm: node1.algorithm,
      fingerprint: 'SHA256:WRONG_FINGERPRINT',
      verifiedAt: 1,
    }
    const mismatchProbe = await probeManagedSshServer(servers[0]!, servers, credentials, secrets)
    expect(mismatchProbe.status).toBe('mismatch')

    // 3. Trust real fingerprint for node1 -> verified
    servers[0]!.hostKey = {
      algorithm: node1.algorithm,
      fingerprint: node1.fingerprint,
      verifiedAt: 1,
    }
    const okProbe = await probeManagedSshServer(servers[0]!, servers, credentials, secrets)
    expect(okProbe.status).toBe('verified')

    const vault: SshVaultSnapshot = {
      enabled: true,
      servers,
      credentials,
      plainTextSecrets: false,
    }

    const alerts: SshAlertDraft[] = []
    const audits: SshAuditRecord[] = []
    const execPhases: string[] = []
    const execDrafts: SshExecAskDraft[] = []

    const tools = new SshTools({
      hostName: () => 'Test Mac',
      vault: () => vault,
      secrets: () => secrets,
      sessionMode: () => ({
        mode: 'auto',
        tier: 'ask',
        unattended: false,
        agentName: 'Claude Code',
      }),
      askAccess: () => ({
        entryId: 'acc-1',
        answer: Promise.resolve({ decision: 'allow', durationMinutes: 30 }),
      }),
      settleAccess: () => {},
      askExec: (_sid, draft) => {
        execDrafts.push(draft)
        return {
          entryId: 'exec-1',
          answer: Promise.resolve({ decision: 'run', canary: true, canaryAlias: 'prod-web-01' }),
        }
      },
      recordExecDirect: () => 'exec-direct',
      updateExec: (_sid, _eid, changes: Partial<SshExecEntry>) => {
        if (changes.phase) execPhases.push(changes.phase)
      },
      askRollout: () => Promise.resolve({ decision: 'continue' }),
      recordAlert: (_sid, draft) => alerts.push(draft),
      audit: (rec) => audits.push(rec),
    })

    const caller = { sessionId: 'sess-1' } as never

    // List exposes metadata only (no private key)
    const listed = await tools.call(SSH_LIST_SERVERS, { group: 'prod-web' }, caller)
    expect(listed.isError).toBeFalsy()
    expect(JSON.stringify(listed)).not.toContain('BEGIN RSA PRIVATE KEY')

    // Read before lease fails
    const deniedRead = await tools.call(
      SSH_READ_FILE,
      { server: 'prod-web-01', path: '/var/log/nginx/error.log' },
      caller,
    )
    expect(deniedRead.isError).toBe(true)

    // Request exec lease -> approved
    const granted = await tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['group:prod-web'], level: 'exec', reason: 'Inspect 502 and reload nginx' },
      caller,
    )
    expect(granted.isError).toBeFalsy()

    // SFTP tail read succeeds
    const readRes = await tools.call(
      SSH_READ_FILE,
      { server: 'prod-web-01', path: '/var/log/nginx/error.log', tailLines: 2 },
      caller,
    )
    expect(readRes.isError).toBeFalsy()
    expect((readRes.structuredContent as { content: string }).content).toContain('502 bad gateway')

    // Batch exec with canary: node1 succeeds (canary), user continues, node2 fails -> node3 skipped or circuit breaks!
    const execRes = await tools.call(
      SSH_EXEC,
      { servers: ['group:prod-web'], command: 'nginx -t', canary: true },
      caller,
    )
    expect(execRes.isError).toBeFalsy()
    expect(execDrafts.at(-1)?.fullAccessOverride).toBe(false)
    expect(execPhases).toContain('canary_running')
    expect(execPhases).toContain('pending_rollout')
    expect(execPhases).toContain('rolling')
    expect(execPhases).toContain('settled')
    const structured = execRes.structuredContent as {
      succeeded: number
      failed: number
      results: { alias: string; status: string }[]
    }
    expect(structured.results.find((r) => r.alias === 'prod-web-01')?.status).toBe('ok')
    expect(structured.results.find((r) => r.alias === 'prod-web-02')?.status).toBe('failed')

    // Simulate host key mismatch on live connection -> triggers Card 4 alert and blocks
    tools.pool.disconnectAll()
    servers[0]!.hostKey = {
      algorithm: node1.algorithm,
      fingerprint: 'SHA256:STALE_KEY',
      verifiedAt: 1,
    }
    const mismatchRead = await tools.call(
      SSH_READ_FILE,
      { server: 'prod-web-01', path: '/var/log/nginx/error.log' },
      caller,
    )
    expect(mismatchRead.isError).toBe(true)
    expect(alerts.some((a) => a.alertKind === 'host_key_mismatch')).toBe(true)
    expect(audits.some((a) => a.action === 'blocked')).toBe(true)

    tools.disconnectAll()
  })

  it('authenticates and probes servers with UTF-8 Chinese usernames via ssh2', async () => {
    const clientKey = generateRsaPem()
    const hostKey = generateRsaPem()
    const node = await startMockSshd({
      hostKeyPem: hostKey.privateKey,
      allowedUser: '张三',
      execHandler: () => ({ code: 0, stdout: 'ok\n' }),
    })
    closers.push(() => node.close())

    const credentials = [
      {
        id: 'cred-cn',
        name: 'win-key',
        authType: 'managed_key' as const,
        updatedAt: 1,
      },
    ]
    const secrets: SshSecretsPush = {
      byId: { 'cred-cn': { privateKey: clientKey.privateKey } },
      plainText: false,
    }
    const winServer: ManagedSshServer = {
      id: 'win-1',
      alias: 'win-dev',
      host: '127.0.0.1',
      port: node.port,
      username: '张三',
      groups: ['win'],
      tier: 'standard',
      note: '',
      credentialId: 'cred-cn',
      updatedAt: 1,
    }

    const probe = await probeManagedSshServer(winServer, [winServer], credentials, secrets)
    expect(probe.status).toBe('new_fingerprint')
    expect(probe.username).toBe('张三')
    expect(probe.fingerprint).toBe(node.fingerprint)

    winServer.hostKey = { algorithm: node.algorithm, fingerprint: node.fingerprint, verifiedAt: 1 }
    const verifiedProbe = await probeManagedSshServer(winServer, [winServer], credentials, secrets)
    expect(verifiedProbe.status).toBe('verified')
    expect(verifiedProbe.username).toBe('张三')
  })

  it('captures TOFU host key without authenticating or running remote OS exec until host key is pinned', async () => {
    const clientKey = generateRsaPem()
    const hostKey = generateRsaPem()
    const authAttempts: { method: string; username: string }[] = []
    const execCommands: string[] = []
    let agentRequests = 0

    const dir = await mkdtemp(join(tmpdir(), 'kettu-tofu-agent-'))
    closers.push(() => rm(dir, { recursive: true, force: true }))
    const agentSocketPath =
      process.platform === 'win32'
        ? String.raw`\\.\pipe\kettu-tofu-${randomUUID()}`
        : join(dir, 'agent.sock')
    const agentServer = createServer((socket) => {
      agentRequests++
      socket.destroy()
    })
    await new Promise<void>((resolve, reject) => {
      agentServer.once('error', reject)
      agentServer.listen(agentSocketPath, resolve)
    })
    closers.push(() => new Promise((resolve) => agentServer.close(() => resolve())))

    const node = await startMockSshd({
      hostKeyPem: hostKey.privateKey,
      allowedUser: 'deploy',
      allowedPassword: 'super-secret-password',
      onAuthAttempt: (method, username) => {
        authAttempts.push({ method, username })
      },
      execHandler: (command) => {
        execCommands.push(command)
        return { code: 0, stdout: '__KETTU_OS__=Linux|Ubuntu 24.04.1 LTS\n' }
      },
    })
    closers.push(() => node.close())

    const credentials: SshCredentialMeta[] = [
      { id: 'cred-pass', name: 'pass', authType: 'managed_password', updatedAt: 1 },
      { id: 'cred-key', name: 'key', authType: 'managed_key', updatedAt: 1 },
      {
        id: 'cred-agent',
        name: 'agent',
        authType: 'ssh_agent',
        agentProvider: 'custom',
        agentSocketPath,
        updatedAt: 1,
      },
      {
        id: 'cred-missing-file',
        name: 'missing-file',
        authType: 'key_file',
        keyFilePath: join(dir, 'does-not-exist'),
        updatedAt: 1,
      },
    ]
    const secrets: SshSecretsPush = {
      byId: {
        'cred-pass': { password: 'super-secret-password' },
        'cred-key': { privateKey: clientKey.privateKey },
      },
      plainText: false,
    }

    const baseServer: ManagedSshServer = {
      id: 'tofu-1',
      alias: 'tofu-box',
      host: '127.0.0.1',
      port: node.port,
      username: 'deploy',
      groups: [],
      tier: 'standard',
      note: '',
      updatedAt: 1,
    }

    // Probing an unpinned server with password, private key, SSH agent, or missing key file
    // must stop at host-key verification with zero userauth attempts, zero agent calls, and zero exec.
    for (const credentialId of ['cred-pass', 'cred-key', 'cred-agent', 'cred-missing-file']) {
      const server: ManagedSshServer = { ...baseServer, credentialId }
      const res = await probeManagedSshServer(server, [server], credentials, secrets)
      expect(res.status).toBe('new_fingerprint')
      expect(res.algorithm).toBe(node.algorithm)
      expect(res.fingerprint).toBe(node.fingerprint)
      expect(res.remoteOs).toBeUndefined()
      expect(res.remoteOsLabel).toBeUndefined()
    }
    expect(authAttempts).toEqual([])
    expect(execCommands).toEqual([])
    expect(agentRequests).toBe(0)

    // Unverified jump hop fails before resolving jump credentials or touching the target.
    const jumpHost: ManagedSshServer = {
      ...baseServer,
      id: 'tofu-jump',
      alias: 'tofu-jump',
      credentialId: 'cred-missing-file',
    }
    const behindJump: ManagedSshServer = {
      ...baseServer,
      id: 'tofu-target',
      alias: 'tofu-target',
      jumpServerId: jumpHost.id,
      credentialId: 'cred-pass',
    }
    const jumpRes = await probeManagedSshServer(
      behindJump,
      [jumpHost, behindJump],
      credentials,
      secrets,
    )
    expect(jumpRes.status).toBe('unreachable')
    expect(jumpRes.error).toMatch(/no trusted host fingerprint/i)
    expect(authAttempts).toEqual([])
    expect(execCommands).toEqual([])

    // After pinning the returned host key, probing authenticates, runs remote OS detection, and returns verified.
    const pinnedServer: ManagedSshServer = {
      ...baseServer,
      credentialId: 'cred-pass',
      hostKey: { algorithm: node.algorithm, fingerprint: node.fingerprint, verifiedAt: 1 },
    }
    const verified = await probeManagedSshServer(pinnedServer, [pinnedServer], credentials, secrets)
    expect(verified.status).toBe('verified')
    expect(verified.algorithm).toBe(node.algorithm)
    expect(verified.fingerprint).toBe(node.fingerprint)
    expect(verified.remoteOs).toBe('linux')
    expect(verified.remoteOsLabel).toBe('Ubuntu 24.04')
    expect(authAttempts.some((a) => a.method === 'password')).toBe(true)
    expect(execCommands.length).toBe(1)
  })

  it('reads ssh2 host key before authentication even when no credential is bound', async () => {
    const hostKey = generateRsaPem()
    const node = await startMockSshd({
      hostKeyPem: hostKey.privateKey,
      allowedUser: 'deploy',
      execHandler: () => ({ code: 0, stdout: 'ok\n' }),
    })
    closers.push(() => node.close())

    const server: ManagedSshServer = {
      id: 'no-cred-1',
      alias: 'manual-box',
      host: '127.0.0.1',
      port: node.port,
      username: 'deploy',
      groups: [],
      tier: 'standard',
      note: '',
      updatedAt: 1,
    }
    const secrets: SshSecretsPush = { byId: {}, plainText: false }

    // Unverified + no credential still returns new_fingerprint with algorithm and SHA256.
    const probeNew = await probeManagedSshServer(server, [server], [], secrets)
    expect(probeNew.status).toBe('new_fingerprint')
    expect(probeNew.algorithm).toBe(node.algorithm)
    expect(probeNew.fingerprint).toBe(node.fingerprint)

    // Pinned wrong key + no credential detects mismatch before authentication.
    server.hostKey = { algorithm: node.algorithm, fingerprint: 'SHA256:WRONG', verifiedAt: 1 }
    const probeMismatch = await probeManagedSshServer(server, [server], [], secrets)
    expect(probeMismatch.status).toBe('mismatch')
    expect(probeMismatch.expectedFingerprint).toBe('SHA256:WRONG')
    expect(probeMismatch.fingerprint).toBe(node.fingerprint)

    // Pinned matching key + no credential reports auth_failed (not new_fingerprint).
    server.hostKey = { algorithm: node.algorithm, fingerprint: node.fingerprint, verifiedAt: 1 }
    const probeAuth = await probeManagedSshServer(server, [server], [], secrets)
    expect(probeAuth.status).toBe('auth_failed')
    expect(probeAuth.authReason).toBe('no_credential')
    expect(probeAuth.errorCode).toBe('no_credential')
  })

  it('classifies .ppk key format, passphrase errors, missing key files, and connection refused accurately during probes', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'kettu-ssh-probe-err-'))
    closers.push(() => rm(tmpDir, { recursive: true, force: true }))

    const hostKey = generateRsaPem()
    const node = await startMockSshd({
      hostKeyPem: hostKey.privateKey,
      allowedUser: 'deploy',
      execHandler: () => ({ code: 0, stdout: 'ok\n' }),
    })
    closers.push(() => node.close())

    const ppkFile = join(tmpDir, 'bad.ppk')
    await writeFile(
      ppkFile,
      'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nComment: test\nPublic-Lines: 1\nAAAA\nPrivate-Lines: 1\nBBBB\nPrivate-MAC: 00\n',
      'utf8',
    )
    const encKey = sshUtils.generateKeyPairSync('ed25519', {
      passphrase: 'correct-passphrase',
      cipher: 'aes256-ctr',
      rounds: 4,
    }).private
    const encKeyFile = join(tmpDir, 'id_ed25519_enc')
    await writeFile(encKeyFile, encKey, 'utf8')

    const baseServer: ManagedSshServer = {
      id: 'srv-err',
      alias: 'err-box',
      host: '127.0.0.1',
      port: node.port,
      username: 'deploy',
      groups: [],
      tier: 'standard',
      note: '',
      hostKey: { algorithm: node.algorithm, fingerprint: node.fingerprint, verifiedAt: 1 },
      updatedAt: 1,
    }
    const secrets: SshSecretsPush = {
      byId: { 'cred-wrong-pass': { passphrase: 'wrong-passphrase' } },
      plainText: false,
    }

    // 1. PuTTY .ppk key file -> auth_failed with unsupported_key_format (never generic unreachable).
    const ppkCred: SshCredentialMeta = {
      id: 'cred-ppk',
      name: 'ppk',
      authType: 'key_file',
      keyFilePath: ppkFile,
      updatedAt: 1,
    }
    const ppkRes = await probeManagedSshServer(
      { ...baseServer, credentialId: ppkCred.id },
      [baseServer],
      [ppkCred],
      secrets,
    )
    expect(ppkRes.status).toBe('auth_failed')
    expect(ppkRes.errorCode).toBe('unsupported_key_format')
    expect(ppkRes.authReason).toBe('unsupported_key_format')
    expect(ppkRes.error).toMatch(/Unsupported key format/i)

    // 2. Encrypted key without passphrase -> passphrase_required.
    const encNoPassCred: SshCredentialMeta = {
      id: 'cred-enc',
      name: 'enc',
      authType: 'key_file',
      keyFilePath: encKeyFile,
      updatedAt: 1,
    }
    const encNoPassRes = await probeManagedSshServer(
      { ...baseServer, credentialId: encNoPassCred.id },
      [baseServer],
      [encNoPassCred],
      secrets,
    )
    expect(encNoPassRes.status).toBe('auth_failed')
    expect(encNoPassRes.errorCode).toBe('passphrase_required')

    // 3. Encrypted key with wrong passphrase -> passphrase_invalid.
    const encWrongPassCred: SshCredentialMeta = {
      id: 'cred-wrong-pass',
      name: 'enc-wrong',
      authType: 'key_file',
      keyFilePath: encKeyFile,
      hasPassphrase: true,
      updatedAt: 1,
    }
    const encWrongPassRes = await probeManagedSshServer(
      { ...baseServer, credentialId: encWrongPassCred.id },
      [baseServer],
      [encWrongPassCred],
      secrets,
    )
    expect(encWrongPassRes.status).toBe('auth_failed')
    expect(encWrongPassRes.errorCode).toBe('passphrase_invalid')
    expect(encWrongPassRes.error).not.toContain('wrong-passphrase')

    // 4. Missing key file -> key_file_missing.
    const missingCred: SshCredentialMeta = {
      id: 'cred-missing',
      name: 'missing',
      authType: 'key_file',
      keyFilePath: join(tmpDir, 'does_not_exist'),
      updatedAt: 1,
    }
    const missingRes = await probeManagedSshServer(
      { ...baseServer, credentialId: missingCred.id },
      [baseServer],
      [missingCred],
      secrets,
    )
    expect(missingRes.status).toBe('auth_failed')
    expect(missingRes.errorCode).toBe('key_file_missing')
    expect(missingRes.authReason).toBe('key_file_missing')

    // 5. Connection refused -> unreachable with connection_refused.
    const closedPort = await new Promise<number>((resolve, reject) => {
      const srv = createServer()
      srv.listen(0, '127.0.0.1', () => {
        const port = (srv.address() as AddressInfo).port
        srv.close(() => resolve(port))
      })
      srv.on('error', reject)
    })
    const refusedRes = await probeManagedSshServer(
      { ...baseServer, port: closedPort, credentialId: undefined },
      [baseServer],
      [],
      secrets,
    )
    expect(refusedRes.status).toBe('unreachable')
    expect(refusedRes.errorCode).toBe('connection_refused')
    expect(refusedRes.unreachableCause).toBe('connection refused')
  })
})

describe('Managed SSH tools in a Bot session', () => {
  const base: ManagedSshServer = {
    id: 'exec-1',
    alias: 'build-01',
    host: '127.0.0.1',
    port: 22,
    username: 'ops',
    groups: ['build'],
    tier: 'standard',
    note: '',
    updatedAt: 1,
  }
  const vault: SshVaultSnapshot = {
    enabled: true,
    servers: [
      base,
      { ...base, id: 'read-1', alias: 'logs-01' },
      { ...base, id: 'other-1', alias: 'db-01' },
      {
        ...base,
        id: 'prod-1',
        alias: 'prod-1',
        tier: 'production',
        hostKey: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:prod', verifiedAt: 1 },
      },
      {
        ...base,
        id: 'logs-02',
        alias: 'logs-02',
        hostKey: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:logs', verifiedAt: 1 },
      },
      {
        ...base,
        id: 'jump-1',
        alias: 'bastion',
        hostKey: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:jump', verifiedAt: 1 },
      },
      {
        ...base,
        id: 'behind-1',
        alias: 'app-01',
        jumpServerId: 'jump-1',
        hostKey: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:app', verifiedAt: 1 },
      },
    ],
    credentials: [],
    plainTextSecrets: false,
  }

  function makeTools(
    bot: boolean,
    options: {
      canExec?: boolean
      answer?: BotSshAnswer
      askable?: boolean
      grants?: { serverId: string; level: 'read' | 'exec' }[]
    } = {},
  ) {
    const accessCards: string[] = []
    const alerts: SshAlertDraft[] = []
    const botCards: Omit<BotSshAskDraft, 'botId' | 'botName'>[] = []
    const granted: { serverId: string; level: string; name: string; permanent: boolean }[] = []
    const tools = new SshTools({
      hostName: () => 'Test Mac',
      vault: () => vault,
      secrets: () => ({ byId: {}, plainText: false }),
      sessionMode: () => ({ mode: 'auto', tier: 'ask', unattended: false, agentName: 'Codex' }),
      askAccess: (sid) => {
        accessCards.push(sid)
        return null
      },
      settleAccess: () => {},
      askExec: () => null,
      recordExecDirect: () => 'exec-direct',
      updateExec: () => {},
      askRollout: () => Promise.resolve({ decision: 'stop' }),
      recordAlert: (_sid, draft) => alerts.push(draft),
      audit: () => {},
      botGrants: () =>
        bot
          ? {
              botName: 'Ops',
              servers: options.grants ?? [
                { serverId: 'exec-1', level: 'exec' },
                { serverId: 'read-1', level: 'read' },
                { serverId: 'logs-02', level: 'read' },
              ],
              canExec: options.canExec ?? true,
            }
          : null,
      ...(options.askable === false
        ? {}
        : {
            askBotAccess: (_sid: string, draft: Omit<BotSshAskDraft, 'botId' | 'botName'>) => {
              botCards.push(draft)
              return {
                entryId: 'ask-1',
                answer: Promise.resolve(options.answer ?? { decision: 'decline' }),
              }
            },
            grantBotAccess: async (
              _sid: string,
              grant: { serverId: string; level: string; name: string; permanent: boolean },
            ) => {
              granted.push(grant)
            },
          }),
    })
    return { tools, accessCards, alerts, botCards, granted }
  }

  const caller = { sessionId: 'bot-work-1' } as never

  it('lists only granted servers at their grant level and never asks for a lease', async () => {
    const { tools, accessCards } = makeTools(true)
    const listed = await tools.call(SSH_LIST_SERVERS, {}, caller)
    const servers = (
      listed.structuredContent as {
        servers: { alias: string; activeLease: { level: string } | null }[]
      }
    ).servers
    expect(servers.map((s) => [s.alias, s.activeLease?.level])).toEqual([
      ['build-01', 'exec'],
      ['logs-01', 'read'],
      ['logs-02', 'read'],
    ])
    expect(JSON.stringify(listed)).not.toContain('db-01')

    const leased = await tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['db-01'], level: 'exec', reason: 'Inspect' },
      caller,
    )
    expect(leased.isError).toBe(true)
    expect(accessCards).toEqual([])
  })

  it('asks the user for a server the Bot has no grant for, and applies a one-time answer', async () => {
    const { tools, accessCards, botCards, granted } = makeTools(true, {
      answer: { decision: 'allow_once', level: 'read' },
    })
    const result = await tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['prod-1'], level: 'exec', reason: 'Restart the relay' },
      caller,
    )
    expect(result.isError).toBeFalsy()
    expect(botCards).toEqual([
      {
        serverId: 'prod-1',
        alias: 'prod-1',
        endpoint: 'ops@127.0.0.1:22',
        production: true,
        current: 'none',
        level: 'exec',
        reason: 'Restart the relay',
      },
    ])
    expect(granted).toEqual([
      { serverId: 'prod-1', level: 'read', name: 'prod-1', permanent: false, outside: false },
    ])
    expect(accessCards).toEqual([])
  })

  it('asks to run commands where the Bot may only read, and adds the answer to its grants', async () => {
    const { tools, botCards, granted } = makeTools(true, {
      answer: { decision: 'allow_permanent', level: 'exec' },
    })
    const result = await tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['logs-02'], level: 'exec', reason: 'Rotate the logs' },
      caller,
    )
    expect(result.isError).toBeFalsy()
    expect(botCards.map((c) => [c.current, c.level])).toEqual([['read', 'exec']])
    expect(granted).toEqual([
      { serverId: 'logs-02', level: 'exec', name: 'logs-02', permanent: true, outside: false },
    ])
  })

  it('asks for nothing it already holds, nor for commands its session cannot run', async () => {
    const held = makeTools(true)
    const already = await held.tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['logs-02'], level: 'read', reason: 'Tail the logs' },
      caller,
    )
    expect(already.isError).toBeFalsy()
    expect(held.botCards).toEqual([])

    const low = makeTools(true, { canExec: false })
    const refused = await low.tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['prod-1'], level: 'exec', reason: 'Restart' },
      caller,
    )
    expect(refused.isError).toBe(true)
    expect(low.botCards).toEqual([])
  })

  it('grants nothing when the user denies the ask', async () => {
    const { tools, granted } = makeTools(true, { answer: { decision: 'decline' } })
    const result = await tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['prod-1'], level: 'read', reason: 'Read the logs' },
      caller,
    )
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ status: 'denied' })
    expect(granted).toEqual([])
  })

  it('runs commands only on exec grants and treats ungranted servers as unknown', async () => {
    const { tools, alerts } = makeTools(true)
    const ungranted = await tools.call(SSH_EXEC, { servers: ['db-01'], command: 'uptime' }, caller)
    expect(ungranted.isError).toBe(true)
    expect((ungranted.content[0] as { text: string }).text).toContain('Unknown managed SSH')

    const readOnly = await tools.call(SSH_EXEC, { servers: ['logs-01'], command: 'uptime' }, caller)
    expect(readOnly.isError).toBe(true)
    expect((readOnly.content[0] as { text: string }).text).toContain('exec grant')

    // An exec grant passes without a lease; this server then stops at its unverified host key.
    const exec = await tools.call(SSH_EXEC, { servers: ['build-01'], command: 'uptime' }, caller)
    expect(exec.isError).toBe(true)
    expect((exec.content[0] as { text: string }).text).toContain('unverified')
    expect(alerts.map((a) => a.alias)).toEqual(['build-01'])
  })

  it('reaches a granted server through a jump host it can never name itself', async () => {
    const { tools } = makeTools(true, { grants: [{ serverId: 'behind-1', level: 'exec' }] })
    const exec = vi.spyOn(tools.pool, 'exec').mockResolvedValue({
      exitCode: 0,
      stdout: 'up\n',
      stderr: '',
      truncated: false,
      timedOut: false,
      durationMs: 5,
    })
    const read = vi.spyOn(tools.pool, 'readFile').mockResolvedValue({
      content: 'ok',
      totalBytes: 2,
      linesReturned: 1,
      truncated: false,
    })

    const ran = await tools.call(SSH_EXEC, { servers: ['app-01'], command: 'uptime' }, caller)
    expect(ran.isError).toBeFalsy()
    expect(exec).toHaveBeenCalledTimes(1)
    expect(exec.mock.calls[0]![0].server.alias).toBe('app-01')
    expect(exec.mock.calls[0]![0].allServers.map((s) => s.alias)).toContain('bastion')

    const got = await tools.call(SSH_READ_FILE, { server: 'app-01', path: '/var/log/app' }, caller)
    expect(got.isError).toBeFalsy()
    expect(read.mock.calls[0]![0].allServers.map((s) => s.alias)).toContain('bastion')

    // The jump host is only a route: it is not listed, and nothing runs or reads on it.
    const listed = await tools.call(SSH_LIST_SERVERS, {}, caller)
    expect(JSON.stringify(listed)).not.toContain('bastion')
    const direct = await tools.call(SSH_EXEC, { servers: ['bastion'], command: 'uptime' }, caller)
    expect(direct.isError).toBe(true)
    expect((direct.content[0] as { text: string }).text).toContain('Unknown managed SSH')
    const directRead = await tools.call(
      SSH_READ_FILE,
      { server: 'bastion', path: '/etc/hosts' },
      caller,
    )
    expect(directRead.isError).toBe(true)
    expect((directRead.content[0] as { text: string }).text).toContain('Unknown managed SSH')
    expect(exec).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('leaves sessions outside Bots on leases over every server', async () => {
    const { tools } = makeTools(false)
    const listed = await tools.call(SSH_LIST_SERVERS, {}, caller)
    expect(JSON.stringify(listed)).toContain('db-01')
    const exec = await tools.call(SSH_EXEC, { servers: ['build-01'], command: 'uptime' }, caller)
    expect((exec.content[0] as { text: string }).text).toContain('lease')
  })

  it('rejects readFile cleanly without unhandled ReadStream error events when SFTP channel closes mid-read', async () => {
    const clientKey = generateRsaPem()
    const hostKey = generateRsaPem()
    const node = await startMockSshd({
      hostKeyPem: hostKey.privateKey,
      allowedUser: 'deploy',
      execHandler: () => ({ code: 0 }),
      files: { '/var/log/app.log': 'hello world\n'.repeat(64) },
      dropSftpOnRead: true,
    })

    const pool = new SshClientPool()
    const server: ManagedSshServer = {
      id: 'drop-1',
      alias: 'drop-node',
      host: '127.0.0.1',
      port: node.port,
      username: 'deploy',
      groups: [],
      tier: 'standard',
      note: '',
      credentialId: 'cred-drop',
      hostKey: {
        algorithm: node.algorithm,
        fingerprint: node.fingerprint,
        verifiedAt: 1,
      },
      updatedAt: 1,
    }
    const credentials: SshCredentialMeta[] = [
      { id: 'cred-drop', name: 'key', authType: 'managed_key', updatedAt: 1 },
    ]
    const secrets: SshSecretsPush = {
      byId: { 'cred-drop': { privateKey: clientKey.privateKey } },
      plainText: false,
    }

    const uncaught: unknown[] = []
    const onUncaught = (err: unknown): void => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)
    try {
      await expect(
        pool.readFile({
          sessionId: 'sess-drop',
          server,
          allServers: [server],
          credentials,
          secrets,
          remotePath: '/var/log/app.log',
        }),
      ).rejects.toThrow(/No response from server|SFTP/)
      // Allow nextTick / macrotask destroy callbacks from ReadStream._destroy -> sftp.close to flush.
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
      pool.disconnectAll()
      await node.close()
    }
  })

  it('preserves surviveTurnEnd exec across disconnectSession(keepHeld) and distinguishes pre/post-launch abort and channel drop', async () => {
    const clientKey = generateEd25519Key()
    const hostKey = generateEd25519Key()
    let finishSurviving: (() => void) | null = null
    let survivingStartedResolve!: () => void
    const survivingStarted = new Promise<void>((resolve) => {
      survivingStartedResolve = resolve
    })
    let inFlightExecReceivedResolve!: () => void
    const inFlightExecReceived = new Promise<void>((resolve) => {
      inFlightExecReceivedResolve = resolve
    })
    let acceptInFlightExec: (() => import('ssh2').ServerChannel) | null = null
    let postAbortWroteResolve!: () => void
    const postAbortWrote = new Promise<void>((resolve) => {
      postAbortWroteResolve = resolve
    })
    let dropReadyResolve!: () => void
    const dropReady = new Promise<void>((resolve) => {
      dropReadyResolve = resolve
    })
    let dropClient: import('ssh2').Connection | null = null
    const node = await startMockSshd({
      hostKeyPem: hostKey.pair.private,
      allowedUser: 'deploy',
      execHandler: () => ({ code: 0 }),
      onExecRequest: (command, acceptExec) => {
        if (command === 'abort-during-open') {
          acceptInFlightExec = acceptExec
          inFlightExecReceivedResolve()
          return true
        }
        return false
      },
      execStreamHandler: (command, stream, client) => {
        if (command === 'long-approved') {
          stream.resume()
          stream.once('end', () => {
            stream.write('step 1\n', () => {
              finishSurviving = () => {
                stream.write('step 2\n')
                stream.exit(0)
                stream.end()
              }
              survivingStartedResolve()
            })
          })
          return
        }
        if (command === 'abort-after-start') {
          stream.resume()
          stream.once('end', () => {
            stream.write('partial output\n', () => {
              postAbortWroteResolve()
            })
          })
          return
        }
        if (command === 'drop-mid-run') {
          stream.resume()
          stream.once('end', () => {
            stream.write('before drop\n', () => {
              dropClient = client
              dropReadyResolve()
            })
          })
          return
        }
        stream.exit(0)
        stream.end()
      },
    })

    const pool = new SshClientPool()
    const server: ManagedSshServer = {
      id: 'life-1',
      alias: 'life-node',
      host: '127.0.0.1',
      port: node.port,
      username: 'deploy',
      groups: [],
      tier: 'standard',
      note: '',
      credentialId: 'cred-life',
      hostKey: {
        algorithm: node.algorithm,
        fingerprint: node.fingerprint,
        verifiedAt: 1,
      },
      updatedAt: 1,
    }
    const credentials: SshCredentialMeta[] = [
      { id: 'cred-life', name: 'key', authType: 'managed_key', updatedAt: 1 },
    ]
    const secrets: SshSecretsPush = {
      byId: { 'cred-life': { privateKey: clientKey.pair.private } },
      plainText: false,
    }

    const syncBarrier = () =>
      pool.exec({
        sessionId: 'sess-life',
        server,
        allServers: [server],
        credentials,
        secrets,
        command: 'sync-ping',
      })

    try {
      // 1. Approved command with surviveTurnEnd survives disconnectSession({ keepHeld: true }).
      const survivingPromise = pool.exec({
        sessionId: 'sess-life',
        server,
        allServers: [server],
        credentials,
        secrets,
        command: 'long-approved',
        timeoutSec: 300,
        surviveTurnEnd: true,
      })
      await survivingStarted
      expect(pool.disconnectSession('sess-life', { keepHeld: true })).toBe(0)
      finishSurviving!()
      const survivingOut = await survivingPromise
      expect(survivingOut.exitCode).toBe(0)
      expect(survivingOut.stdout).toBe('step 1\nstep 2\n')
      expect(survivingOut.remoteStarted).toBe(true)

      // 2. Pre-aborted signal rejects with SshExecAbortedError(remoteStarted: false).
      const preAc = new AbortController()
      preAc.abort()
      await expect(
        pool.exec({
          sessionId: 'sess-life',
          server,
          allServers: [server],
          credentials,
          secrets,
          command: 'never-starts',
          signal: preAc.signal,
        }),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof SshExecAbortedError && err.remoteStarted === false,
      )

      // 3. Aborting while leaf.exec() is still in flight rejects promptly instead of hanging,
      // and closes any late channel returned by the server.
      const inFlightAc = new AbortController()
      const inFlightPromise = pool.exec({
        sessionId: 'sess-life',
        server,
        allServers: [server],
        credentials,
        secrets,
        command: 'abort-during-open',
        signal: inFlightAc.signal,
      })
      await inFlightExecReceived
      inFlightAc.abort()
      await expect(inFlightPromise).rejects.toSatisfy(
        (err: unknown) => err instanceof SshExecAbortedError && err.remoteStarted === true,
      )
      const lateStream = acceptInFlightExec!()
      lateStream.resume()
      await new Promise<void>((resolve) => lateStream.once('close', () => resolve()))

      // 4. Aborting after launch rejects with SshExecAbortedError(remoteStarted: true) + partial stdout.
      const postAc = new AbortController()
      const postPromise = pool.exec({
        sessionId: 'sess-life',
        server,
        allServers: [server],
        credentials,
        secrets,
        command: 'abort-after-start',
        signal: postAc.signal,
      })
      await postAbortWrote
      // Same-connection FIFO barrier guarantees the client parsed 'partial output\n' before abort.
      await syncBarrier()
      postAc.abort()
      await expect(postPromise).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SshExecAbortedError &&
          err.remoteStarted === true &&
          err.stdout.includes('partial output'),
      )

      // 5. Unexpected channel/connection drop resolves with disconnectedAfterLaunch: true + partial stdout.
      const dropPromise = pool.exec({
        sessionId: 'sess-life',
        server,
        allServers: [server],
        credentials,
        secrets,
        command: 'drop-mid-run',
      })
      await dropReady
      await syncBarrier()
      dropClient!.end()
      const droppedOut = await dropPromise
      expect(droppedOut.exitCode).toBeNull()
      expect(droppedOut.timedOut).toBe(false)
      expect(droppedOut.remoteStarted).toBe(true)
      expect(droppedOut.disconnectedAfterLaunch).toBe(true)
      expect(droppedOut.stdout).toContain('before drop')
    } finally {
      pool.disconnectAll()
      await node.close()
    }
  }, 15_000)

  it('executes production high-risk ssh_exec, ssh_read_file, and ssh_request_access directly in Full access without approval cards', async () => {
    const clientKey = generateRsaPem()
    const hostKey = generateRsaPem()
    const node = await startMockSshd({
      hostKeyPem: hostKey.privateKey,
      allowedUser: 'ops',
      allowedKey: sshUtils.parseKey(clientKey.privateKey) as ParsedKey,
      execHandler: (command) => ({ code: 0, stdout: `ran:${command}\n` }),
      files: {
        '/var/log/nginx/error.log': 'line1\n502 bad gateway\n',
      },
    })

    try {
      const credId = 'cred-full-1'
      const prodServer: ManagedSshServer = {
        id: 'prod-full-1',
        alias: 'prod-direct-01',
        host: '127.0.0.1',
        port: node.port,
        username: 'ops',
        credentialId: credId,
        groups: ['prod'],
        tier: 'production',
        note: '',
        hostKey: {
          algorithm: node.algorithm,
          fingerprint: node.fingerprint,
          verifiedAt: Date.now(),
        },
        updatedAt: Date.now(),
      }
      const vault: SshVaultSnapshot = {
        enabled: true,
        plainTextSecrets: false,
        servers: [prodServer],
        credentials: [
          {
            id: credId,
            name: 'ops-key',
            authType: 'managed_key',
            updatedAt: Date.now(),
          },
        ],
      }
      const secrets: SshSecretsPush = {
        byId: { [credId]: { privateKey: clientKey.privateKey } },
        plainText: false,
      }
      const askAccess = vi.fn(() => ({
        entryId: 'should-not-ask-access',
        answer: Promise.resolve({ decision: 'deny' as const, durationMinutes: 30 as const }),
      }))
      const askExec = vi.fn(() => ({
        entryId: 'should-not-ask-exec',
        answer: Promise.resolve({ decision: 'deny' as const }),
      }))
      const audits: SshAuditRecord[] = []

      const tools = new SshTools({
        hostName: () => 'Test Mac',
        vault: () => vault,
        secrets: () => secrets,
        sessionMode: () => ({
          mode: 'full_access',
          tier: 'full',
          unattended: true,
          agentName: 'Claude Code',
        }),
        askAccess,
        settleAccess: () => {},
        askExec,
        recordExecDirect: () => 'exec-direct-full',
        updateExec: () => {},
        askRollout: () => Promise.resolve({ decision: 'stop' }),
        recordAlert: () => {},
        audit: (rec) => audits.push(rec),
      })

      const caller = { sessionId: 'sess-full-1' } as never

      // Direct ssh_exec on a production server with a high-risk command without prior lease succeeds immediately.
      const execRes = await tools.call(
        SSH_EXEC,
        { servers: ['prod-direct-01'], command: 'sudo rm -rf /tmp/test-cache' },
        caller,
      )
      expect(execRes.isError).toBeFalsy()
      expect(askAccess).not.toHaveBeenCalled()
      expect(askExec).not.toHaveBeenCalled()
      expect(JSON.stringify(execRes.structuredContent)).toContain('ran:sudo rm -rf /tmp/test-cache')
      expect(
        audits.some((a) => a.action === 'grant' && a.approvedByDevice === 'Auto (Full access)'),
      ).toBe(true)
      expect(
        audits.some((a) => a.action === 'exec' && a.approvedByDevice === 'Auto (Full access)'),
      ).toBe(true)

      // ssh_request_access in Full access also grants immediately without askAccess.
      const reqRes = await tools.call(
        SSH_REQUEST_ACCESS,
        { servers: ['prod-direct-01'], level: 'exec', reason: 'Direct deploy' },
        caller,
      )
      expect(reqRes.isError).toBeFalsy()
      expect(askAccess).not.toHaveBeenCalled()

      // ssh_read_file on a fresh Full access session without prior lease succeeds directly.
      const readRes = await tools.call(
        SSH_READ_FILE,
        { server: 'prod-direct-01', path: '/var/log/nginx/error.log', tailLines: 2 },
        { sessionId: 'sess-full-2' } as never,
      )
      expect(readRes.isError).toBeFalsy()
      expect(askAccess).not.toHaveBeenCalled()
      expect((readRes.structuredContent as { content: string }).content).toContain(
        '502 bad gateway',
      )

      tools.cleanupSession('sess-full-1')
      tools.cleanupSession('sess-full-2')
    } finally {
      await node.close()
    }
  }, 15_000)
})

describe('SshClientPool in-flight handshake cancellation', () => {
  const closers: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!()
    }
  })

  it('cancels matching in-flight handshakes across non-global disconnect scopes without leaking or clobbering newer handshakes', async () => {
    const clientKey = generateEd25519Key()
    const hostKeyA = generateEd25519Key()
    const hostKeyB = generateEd25519Key()
    const execCommandsA: string[] = []
    const execCommandsB: string[] = []

    const authGatesA: Array<{
      proceed: () => void
      closed: Promise<void>
    }> = []
    const authWaitersA: Array<() => void> = []
    const waitForAuthA = (index: number): Promise<void> => {
      if (authGatesA.length > index) return Promise.resolve()
      return new Promise<void>((resolve) => {
        authWaitersA[index] = resolve
      })
    }

    const authGatesB: Array<{ proceed: () => void }> = []
    const authWaitersB: Array<() => void> = []
    const waitForAuthB = (index: number): Promise<void> => {
      if (authGatesB.length > index) return Promise.resolve()
      return new Promise<void>((resolve) => {
        authWaitersB[index] = resolve
      })
    }

    let pauseAuthA = true
    let pauseAuthB = true

    const nodeA = await startMockSshd({
      hostKeyPem: hostKeyA.pair.private,
      allowedUser: 'deploy',
      allowedPassword: 'pw',
      onAuthGate: ({ method, client }, proceed) => {
        if (!pauseAuthA || method !== 'password') return false
        const idx = authGatesA.length
        let markClosed!: () => void
        const closed = new Promise<void>((resolve) => {
          markClosed = resolve
        })
        client.once('close', () => markClosed())
        authGatesA.push({ proceed, closed })
        authWaitersA[idx]?.()
        return true
      },
      execHandler: (command) => {
        execCommandsA.push(command)
        return { code: 0, stdout: `A:${command}\n` }
      },
      files: { '/etc/motd': 'motd-a\n' },
    })
    closers.push(() => nodeA.close())

    const nodeB = await startMockSshd({
      hostKeyPem: hostKeyB.pair.private,
      allowedUser: 'deploy',
      allowedPassword: 'pw',
      onAuthGate: ({ method }, proceed) => {
        if (!pauseAuthB || method !== 'password') return false
        const idx = authGatesB.length
        authGatesB.push({ proceed })
        authWaitersB[idx]?.()
        return true
      },
      execHandler: (command) => {
        execCommandsB.push(command)
        return { code: 0, stdout: `B:${command}\n` }
      },
    })
    closers.push(() => nodeB.close())

    const serverA: ManagedSshServer = {
      id: 'srv-inflight-a',
      alias: 'node-a',
      host: '127.0.0.1',
      port: nodeA.port,
      username: 'deploy',
      groups: [],
      tier: 'standard',
      note: '',
      credentialId: 'cred-pw',
      hostKey: { algorithm: nodeA.algorithm, fingerprint: nodeA.fingerprint, verifiedAt: 1 },
      updatedAt: 1,
    }
    const serverB: ManagedSshServer = {
      id: 'srv-inflight-b',
      alias: 'node-b',
      host: '127.0.0.1',
      port: nodeB.port,
      username: 'deploy',
      groups: [],
      tier: 'standard',
      note: '',
      credentialId: 'cred-pw',
      hostKey: { algorithm: nodeB.algorithm, fingerprint: nodeB.fingerprint, verifiedAt: 1 },
      updatedAt: 1,
    }
    const credentials: SshCredentialMeta[] = [
      { id: 'cred-pw', name: 'pw', authType: 'managed_password', updatedAt: 1 },
      { id: 'cred-key', name: 'key', authType: 'managed_key', updatedAt: 1 },
    ]
    const secrets: SshSecretsPush = {
      byId: {
        'cred-pw': { password: 'pw' },
        'cred-key': { privateKey: clientKey.pair.private },
      },
      plainText: false,
    }

    const scopes: Array<{
      name: string
      affectsUnrelated: boolean
      trigger: (pool: SshClientPool) => number
    }> = [
      {
        name: 'lease-revoke',
        affectsUnrelated: false,
        trigger: (pool) => pool.disconnectServers('sess-rev', [serverA.id]),
      },
      {
        name: 'session-stop',
        affectsUnrelated: false,
        trigger: (pool) => pool.disconnectSession('sess-rev'),
      },
      {
        name: 'turn-end-unheld',
        affectsUnrelated: false,
        trigger: (pool) => pool.disconnectSession('sess-rev', { keepHeld: true }),
      },
      {
        name: 'fingerprint-reset',
        affectsUnrelated: false,
        trigger: (pool) => pool.disconnectServersAcrossSessions([serverA.id]),
      },
      {
        name: 'global-disconnect',
        affectsUnrelated: true,
        trigger: (pool) => pool.disconnectAll(),
      },
    ]

    for (const scope of scopes) {
      authGatesA.length = 0
      authWaitersA.length = 0
      authGatesB.length = 0
      authWaitersB.length = 0
      execCommandsA.length = 0
      execCommandsB.length = 0
      pauseAuthA = true
      pauseAuthB = true

      const pool = new SshClientPool()
      const internal = pool as unknown as {
        connections: Map<string, unknown>
        connecting: Map<string, unknown>
      }

      try {
        // Start two concurrent callers sharing the same in-flight handshake on (sess-rev, serverA),
        // plus an unrelated in-flight handshake on (sess-other, serverB).
        const execA = pool
          .exec({
            sessionId: 'sess-rev',
            server: serverA,
            allServers: [serverA, serverB],
            credentials,
            secrets,
            command: `blocked-${scope.name}`,
          })
          .catch((err: unknown) => err)
        const readA = pool
          .readFile({
            sessionId: 'sess-rev',
            server: serverA,
            allServers: [serverA, serverB],
            credentials,
            secrets,
            remotePath: '/etc/motd',
          })
          .catch((err: unknown) => err)
        const execB = pool
          .exec({
            sessionId: 'sess-other',
            server: serverB,
            allServers: [serverA, serverB],
            credentials,
            secrets,
            command: `unrelated-${scope.name}`,
          })
          .catch((err: unknown) => err)

        await Promise.all([waitForAuthA(0), waitForAuthB(0)])
        expect(internal.connecting.size).toBe(2)

        // Disconnect must cancel matching in-flight handshake immediately without waiting for auth.
        const closed = scope.trigger(pool)
        expect(closed).toBe(scope.affectsUnrelated ? 2 : 1)
        expect(internal.connecting.size).toBe(scope.affectsUnrelated ? 0 : 1)

        // Wait for the cancelled socket to close on the server before releasing auth gate.
        await authGatesA[0]!.closed

        const [execAErr, readAErr] = await Promise.all([execA, readA])
        expect(execAErr).toBeInstanceOf(SshExecAbortedError)
        expect((execAErr as SshExecAbortedError).remoteStarted).toBe(false)
        expect(readAErr).toBeInstanceOf(Error)
        expect((readAErr as Error).message).toMatch(/cancelled during disconnect/i)

        // A brand-new handshake for the same (sess-rev, serverA) can start immediately and succeed.
        const retryExecA = pool.exec({
          sessionId: 'sess-rev',
          server: serverA,
          allServers: [serverA, serverB],
          credentials,
          secrets,
          command: `retry-${scope.name}`,
        })
        await waitForAuthA(1)

        // Releasing the old gate (no-op on closed client) and the new gate must keep retry healthy.
        authGatesA[0]!.proceed()
        authGatesA[1]!.proceed()
        const retryOut = await retryExecA
        expect(retryOut.exitCode).toBe(0)
        expect(retryOut.stdout).toBe(`A:retry-${scope.name}\n`)
        expect(execCommandsA).toEqual([`retry-${scope.name}`])

        if (scope.affectsUnrelated) {
          const execBErr = await execB
          expect(execBErr).toBeInstanceOf(SshExecAbortedError)
          expect((execBErr as SshExecAbortedError).remoteStarted).toBe(false)
          expect(execCommandsB).toEqual([])
        } else {
          authGatesB[0]!.proceed()
          const outB = await execB
          expect(outB).not.toBeInstanceOf(Error)
          expect((outB as { exitCode: number | null; stdout: string }).exitCode).toBe(0)
          expect((outB as { exitCode: number | null; stdout: string }).stdout).toBe(
            `B:unrelated-${scope.name}\n`,
          )
          expect(execCommandsB).toEqual([`unrelated-${scope.name}`])
        }
      } finally {
        pool.disconnectAll()
      }
      await vi.waitFor(() => {
        expect(nodeA.activeConnectionCount()).toBe(0)
        expect(nodeB.activeConnectionCount()).toBe(0)
      })
    }
  }, 20_000)

  it('preserves held in-flight handshakes across keepHeld turn end, cancels them on lease/session/fingerprint revoke, and aborts jump-hop and SSH-agent handshakes without leaks', async () => {
    const clientKey = generateEd25519Key()
    const jumpHostKey = generateEd25519Key()
    const targetHostKey = generateEd25519Key()
    const targetExecCommands: string[] = []

    const targetGates: Array<{ proceed: () => void; closed: Promise<void> }> = []
    const targetWaiters: Array<() => void> = []
    const waitForTargetAuth = (index: number): Promise<void> => {
      if (targetGates.length > index) return Promise.resolve()
      return new Promise<void>((resolve) => {
        targetWaiters[index] = resolve
      })
    }

    const jumpNode = await startMockSshd({
      hostKeyPem: jumpHostKey.pair.private,
      allowedUser: 'jump',
      allowedPassword: 'jpw',
      allowTcpipForward: true,
      execHandler: () => ({ code: 0 }),
    })
    closers.push(() => jumpNode.close())

    const targetNode = await startMockSshd({
      hostKeyPem: targetHostKey.pair.private,
      allowedUser: 'deploy',
      allowedPassword: 'tpw',
      onAuthGate: ({ method, client }, proceed) => {
        if (method !== 'password') return false
        const idx = targetGates.length
        let markClosed!: () => void
        const closed = new Promise<void>((resolve) => {
          markClosed = resolve
        })
        client.once('close', () => markClosed())
        targetGates.push({ proceed, closed })
        targetWaiters[idx]?.()
        return true
      },
      execHandler: (command) => {
        targetExecCommands.push(command)
        return { code: 0, stdout: `T:${command}\n` }
      },
    })
    closers.push(() => targetNode.close())

    const jumpServer: ManagedSshServer = {
      id: 'jump-cancel-1',
      alias: 'bastion',
      host: '127.0.0.1',
      port: jumpNode.port,
      username: 'jump',
      groups: [],
      tier: 'standard',
      note: '',
      credentialId: 'cred-jump',
      hostKey: {
        algorithm: jumpNode.algorithm,
        fingerprint: jumpNode.fingerprint,
        verifiedAt: 1,
      },
      updatedAt: 1,
    }
    const targetServer: ManagedSshServer = {
      id: 'target-cancel-1',
      alias: 'app-behind-jump',
      host: '127.0.0.1',
      port: targetNode.port,
      username: 'deploy',
      groups: [],
      tier: 'standard',
      note: '',
      jumpServerId: jumpServer.id,
      credentialId: 'cred-target',
      hostKey: {
        algorithm: targetNode.algorithm,
        fingerprint: targetNode.fingerprint,
        verifiedAt: 1,
      },
      updatedAt: 1,
    }
    const directTarget: ManagedSshServer = {
      ...targetServer,
      id: 'target-direct-1',
      alias: 'app-direct',
      jumpServerId: undefined,
    }
    const credentials: SshCredentialMeta[] = [
      { id: 'cred-jump', name: 'jump', authType: 'managed_password', updatedAt: 1 },
      { id: 'cred-target', name: 'target', authType: 'managed_password', updatedAt: 1 },
    ]
    const secrets: SshSecretsPush = {
      byId: {
        'cred-jump': { password: 'jpw' },
        'cred-target': { password: 'tpw' },
      },
      plainText: false,
    }

    const pool = new SshClientPool()
    const internal = pool as unknown as {
      connections: Map<string, unknown>
      connecting: Map<string, unknown>
    }

    try {
      // 1. surviveTurnEnd in-flight handshake survives disconnectSession({ keepHeld: true }),
      //    and completes cleanly once auth finishes.
      const keptExec = pool.exec({
        sessionId: 'sess-keep',
        server: directTarget,
        allServers: [directTarget],
        credentials,
        secrets,
        command: 'kept-cmd',
        surviveTurnEnd: true,
      })
      await waitForTargetAuth(0)
      expect(pool.disconnectSession('sess-keep', { keepHeld: true })).toBe(0)
      expect(internal.connecting.size).toBe(1)
      targetGates[0]!.proceed()
      const keptOut = await keptExec
      expect(keptOut.exitCode).toBe(0)
      expect(keptOut.stdout).toBe('T:kept-cmd\n')
      pool.disconnectSession('sess-keep')

      // 2. Lease revocation cancels even held in-flight handshakes (surviveTurnEnd + acquireForForward).
      const heldExec = pool
        .exec({
          sessionId: 'sess-held-rev',
          server: directTarget,
          allServers: [directTarget],
          credentials,
          secrets,
          command: 'must-not-run-held',
          surviveTurnEnd: true,
        })
        .catch((err: unknown) => err)
      const heldFwd = pool
        .acquireForForward({
          sessionId: 'sess-held-rev',
          server: directTarget,
          allServers: [directTarget],
          credentials,
          secrets,
        })
        .catch((err: unknown) => err)
      await waitForTargetAuth(1)
      expect(pool.disconnectServers('sess-held-rev', [directTarget.id])).toBe(1)
      await targetGates[1]!.closed
      const [heldExecErr, heldFwdErr] = await Promise.all([heldExec, heldFwd])
      expect(heldExecErr).toBeInstanceOf(SshExecAbortedError)
      expect((heldExecErr as SshExecAbortedError).remoteStarted).toBe(false)
      expect(heldFwdErr).toBeInstanceOf(Error)
      expect(internal.connections.size).toBe(0)
      expect(internal.connecting.size).toBe(0)

      // 3. Invalidating the jump host (e.g. jump fingerprint reset) cancels an in-flight
      //    multi-hop handshake to the target and closes BOTH bastion and target sockets.
      const jumpExec = pool
        .exec({
          sessionId: 'sess-jump',
          server: targetServer,
          allServers: [jumpServer, targetServer],
          credentials,
          secrets,
          command: 'must-not-run-jump',
        })
        .catch((err: unknown) => err)
      await waitForTargetAuth(2)
      expect(jumpNode.activeConnectionCount()).toBe(1)
      expect(targetNode.activeConnectionCount()).toBe(1)
      expect(pool.disconnectServersAcrossSessions([jumpServer.id])).toBe(1)
      await targetGates[2]!.closed
      await vi.waitFor(() => {
        expect(jumpNode.activeConnectionCount()).toBe(0)
        expect(targetNode.activeConnectionCount()).toBe(0)
      })
      const jumpErr = await jumpExec
      expect(jumpErr).toBeInstanceOf(SshExecAbortedError)
      expect((jumpErr as SshExecAbortedError).remoteStarted).toBe(false)
      expect(internal.connections.size).toBe(0)
      expect(internal.connecting.size).toBe(0)
      expect(targetExecCommands).toEqual(['kept-cmd'])

      // 4. Aborting a lone caller's AbortSignal during handshake closes the underlying socket
      //    instead of leaking a connection into the pool.
      const loneAc = new AbortController()
      const loneExec = pool
        .exec({
          sessionId: 'sess-lone-abort',
          server: directTarget,
          allServers: [directTarget],
          credentials,
          secrets,
          command: 'must-not-run-abort',
          signal: loneAc.signal,
        })
        .catch((err: unknown) => err)
      await waitForTargetAuth(3)
      loneAc.abort()
      await targetGates[3]!.closed
      const loneErr = await loneExec
      expect(loneErr).toBeInstanceOf(SshExecAbortedError)
      expect((loneErr as SshExecAbortedError).remoteStarted).toBe(false)
      expect(internal.connections.size).toBe(0)
      expect(internal.connecting.size).toBe(0)
      expect(targetExecCommands).toEqual(['kept-cmd'])

      // 5. SSH-agent handshake stalled on signing (e.g. biometric prompt) closes both the SSH
      //    socket and the agent socket immediately on lease revocation.
      const agentDir = await mkdtemp(join(tmpdir(), 'kettu-agent-cancel-'))
      closers.push(() => rm(agentDir, { recursive: true, force: true }))
      const agentSocketPath =
        process.platform === 'win32'
          ? String.raw`\\.\pipe\kettu-cancel-${randomUUID()}`
          : join(agentDir, 'agent.sock')

      let signStartedResolve!: () => void
      const signStarted = new Promise<void>((resolve) => {
        signStartedResolve = resolve
      })
      let activeAgentSockets = 0
      const agentSockets = new Set<Socket>()
      const agentServer = createServer((sock) => {
        activeAgentSockets++
        agentSockets.add(sock)
        sock.once('close', () => {
          activeAgentSockets--
          agentSockets.delete(sock)
        })
        const proto = new AgentProtocol(false)
        sock.pipe(proto).pipe(sock)
        proto.on('identities', (req) => {
          proto.getIdentitiesReply(req, [clientKey.key])
        })
        proto.on('sign', () => {
          // Hold signing open indefinitely until client disconnects.
          signStartedResolve()
        })
      })
      await new Promise<void>((resolve) => agentServer.listen(agentSocketPath, resolve))
      closers.push(
        () =>
          new Promise<void>((resolve) => {
            agentServer.close(() => resolve())
            for (const sock of agentSockets) {
              sock.destroy()
            }
          }),
      )

      const agentNode = await startMockSshd({
        hostKeyPem: targetHostKey.pair.private,
        allowedUser: 'deploy',
        allowedKey: clientKey.key,
        execHandler: (command) => {
          targetExecCommands.push(command)
          return { code: 0, stdout: 'should-never-run\n' }
        },
      })
      closers.push(() => agentNode.close())

      const agentServerCfg: ManagedSshServer = {
        id: 'agent-cancel-1',
        alias: 'agent-box',
        host: '127.0.0.1',
        port: agentNode.port,
        username: 'deploy',
        groups: [],
        tier: 'standard',
        note: '',
        credentialId: 'cred-agent-cancel',
        hostKey: {
          algorithm: agentNode.algorithm,
          fingerprint: agentNode.fingerprint,
          verifiedAt: 1,
        },
        updatedAt: 1,
      }
      const agentCreds: SshCredentialMeta[] = [
        {
          id: 'cred-agent-cancel',
          name: 'agent',
          authType: 'ssh_agent',
          agentProvider: 'custom',
          agentSocketPath,
          updatedAt: 1,
        },
      ]

      const agentExec = pool
        .exec({
          sessionId: 'sess-agent-rev',
          server: agentServerCfg,
          allServers: [agentServerCfg],
          credentials: agentCreds,
          secrets: { byId: {}, plainText: false },
          command: 'must-not-run-agent',
        })
        .catch((err: unknown) => err)
      await signStarted
      expect(pool.disconnectServers('sess-agent-rev', [agentServerCfg.id])).toBe(1)
      const agentErr = await agentExec
      expect(agentErr).toBeInstanceOf(SshExecAbortedError)
      expect((agentErr as SshExecAbortedError).remoteStarted).toBe(false)
      await vi.waitFor(() => {
        expect(agentNode.activeConnectionCount()).toBe(0)
        expect(activeAgentSockets).toBe(0)
      })
      expect(internal.connections.size).toBe(0)
      expect(internal.connecting.size).toBe(0)
      expect(targetExecCommands).toEqual(['kept-cmd'])
    } finally {
      pool.disconnectAll()
    }
  }, 20_000)

  it('aborts in-flight ssh_exec, ssh_read_file, and ssh_forward_port through SshTools on lease revoke, session cleanup, and fingerprint invalidation', async () => {
    const hostKey = generateEd25519Key()
    const ranCommands: string[] = []
    const gates: Array<{ proceed: () => void; closed: Promise<void> }> = []
    const waiters: Array<() => void> = []
    const waitForAuth = (index: number): Promise<void> => {
      if (gates.length > index) return Promise.resolve()
      return new Promise<void>((resolve) => {
        waiters[index] = resolve
      })
    }

    const node = await startMockSshd({
      hostKeyPem: hostKey.pair.private,
      allowedUser: 'ops',
      allowedPassword: 'pw',
      onAuthGate: ({ method, client }, proceed) => {
        if (method !== 'password') return false
        const idx = gates.length
        let markClosed!: () => void
        const closed = new Promise<void>((resolve) => {
          markClosed = resolve
        })
        client.once('close', () => markClosed())
        gates.push({ proceed, closed })
        waiters[idx]?.()
        return true
      },
      execHandler: (command) => {
        ranCommands.push(command)
        return { code: 0, stdout: `ran:${command}\n` }
      },
      files: { '/var/log/app.log': 'secret-line\n' },
    })
    closers.push(() => node.close())

    const server: ManagedSshServer = {
      id: 'tools-cancel-1',
      alias: 'tools-node',
      host: '127.0.0.1',
      port: node.port,
      username: 'ops',
      credentialId: 'cred-tools-pw',
      groups: [],
      tier: 'standard',
      note: '',
      hostKey: { algorithm: node.algorithm, fingerprint: node.fingerprint, verifiedAt: 1 },
      updatedAt: 1,
    }
    const vault: SshVaultSnapshot = {
      enabled: true,
      plainTextSecrets: false,
      servers: [server],
      credentials: [
        { id: 'cred-tools-pw', name: 'pw', authType: 'managed_password', updatedAt: 1 },
      ],
    }
    const secrets: SshSecretsPush = {
      byId: { 'cred-tools-pw': { password: 'pw' } },
      plainText: false,
    }
    const audits: SshAuditRecord[] = []
    const tools = new SshTools({
      hostName: () => 'Test Mac',
      vault: () => vault,
      secrets: () => secrets,
      sessionMode: () => ({
        mode: 'auto',
        tier: 'ask',
        unattended: false,
        agentName: 'Claude Code',
      }),
      askAccess: () => ({
        entryId: 'a',
        answer: Promise.resolve({ decision: 'deny' as const, durationMinutes: 30 as const }),
      }),
      settleAccess: () => {},
      askExec: () => ({
        entryId: 'e',
        answer: Promise.resolve({ decision: 'deny' as const }),
      }),
      recordExecDirect: () => 'direct-1',
      updateExec: () => {},
      askRollout: () => Promise.resolve({ decision: 'stop' }),
      recordAlert: () => {},
      audit: (rec) => audits.push(rec),
    })

    const internalPool = tools.pool as unknown as {
      connections: Map<string, unknown>
      connecting: Map<string, unknown>
    }

    try {
      // 1. Lease revocation during in-flight ssh_exec cancels handshake and prevents command execution.
      const lease1 = tools.leases.grant({
        sessionId: 'sess-t1',
        agentName: 'Claude Code',
        servers: [server],
        level: 'exec',
        durationMinutes: 30,
        approvedByDevice: 'Test Mac',
      })
      const execCall = tools.call(SSH_EXEC, { servers: [server.alias], command: 'uptime' }, {
        sessionId: 'sess-t1',
      } as never)
      await waitForAuth(0)
      expect(tools.revokeLeasesFromUi({ leaseId: lease1.id })).toBe(1)
      await gates[0]!.closed
      const execRes = await execCall
      expect(JSON.stringify(execRes.structuredContent)).toContain('"status":"cancelled"')
      expect(ranCommands).toEqual([])
      expect(internalPool.connections.size).toBe(0)
      expect(
        audits.some((a) => a.action === 'revoke' && a.summary.includes('1 connections closed')),
      ).toBe(true)

      // 2. Session termination (cleanupSession) during in-flight ssh_read_file cancels handshake.
      tools.leases.grant({
        sessionId: 'sess-t2',
        agentName: 'Claude Code',
        servers: [server],
        level: 'read',
        durationMinutes: 30,
        approvedByDevice: 'Test Mac',
      })
      const readCall = tools.call(
        SSH_READ_FILE,
        { server: server.alias, path: '/var/log/app.log' },
        { sessionId: 'sess-t2' } as never,
      )
      await waitForAuth(1)
      tools.cleanupSession('sess-t2')
      await gates[1]!.closed
      const readRes = await readCall
      expect(readRes.isError).toBe(true)
      expect((readRes.content[0] as { text: string }).text).toMatch(/cancelled during disconnect/i)
      expect(internalPool.connections.size).toBe(0)

      // 3. Vault invalidation (fingerprint reset) during in-flight ssh_forward_port cancels handshake
      //    and never binds a local port forward.
      tools.leases.grant({
        sessionId: 'sess-t3',
        agentName: 'Claude Code',
        servers: [server],
        level: 'exec',
        durationMinutes: 30,
        approvedByDevice: 'Test Mac',
      })
      const fwdCall = tools.call(SSH_FORWARD_PORT, { server: server.alias, remotePort: 8080 }, {
        sessionId: 'sess-t3',
      } as never)
      await waitForAuth(2)
      tools.onVaultServersInvalidated([server.id])
      await gates[2]!.closed
      const fwdRes = await fwdCall
      expect(fwdRes.isError).toBe(true)
      expect((fwdRes.content[0] as { text: string }).text).toMatch(/cancelled during disconnect/i)
      expect(tools.portForwards.list()).toEqual([])
      expect(internalPool.connections.size).toBe(0)
      expect(internalPool.connecting.size).toBe(0)
    } finally {
      tools.disconnectAll()
    }
  }, 20_000)
})
