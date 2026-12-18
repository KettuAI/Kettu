import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentProtocol, Server as SshServer, utils as sshUtils, type ParsedKey } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ManagedSshServer,
  SshAuditRecord,
  SshCredentialMeta,
  SshSecretsPush,
  SshVaultSnapshot,
} from '@shared/ssh-vault'
import type { SshExecEntry } from '@shared/thread'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'
import {
  probeManagedSshServer,
  probeManagedSshServers,
  resolveSshAgentEndpoint,
  SshClientPool,
  SshExecAbortedError,
} from './client-pool'
import { evaluateSshExecPolicy } from './policy'
import {
  SSH_EXEC,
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
  const server = new SshServer({ hostKeys: [options.hostKeyPem] }, (client) => {
    connections.add(client)
    client.once('close', () => {
      connections.delete(client)
    })
    let attempts = 0
    client.on('error', () => {})
    client.on('authentication', (ctx) => {
      options.onAuthAttempt?.(ctx.method, ctx.username)
      const handle = () => {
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
      if (options.authDelayMs) {
        setTimeout(handle, options.authDelayMs)
      } else {
        handle()
      }
    })
    client.on('ready', () => {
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
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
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
        unattended: false,
        servers: [prod],
        command: 'uptime',
      }).decision,
    ).toBe('allow')
    expect(
      evaluateSshExecPolicy({
        mode: 'full_access',
        unattended: false,
        servers: [std],
        command: 'sudo rm -rf /etc/nginx/*',
      }).decision,
    ).toBe('allow')
    expect(
      evaluateSshExecPolicy({
        mode: 'full_access',
        unattended: false,
        servers: [std, { ...std, id: 's2' }, { ...std, id: 's3' }, { ...std, id: 's4' }],
        command: 'uptime',
      }).decision,
    ).toBe('allow')
    expect(
      evaluateSshExecPolicy({
        mode: 'full_access',
        unattended: true,
        servers: [prod],
        command: 'sudo rm -rf /etc/nginx/*',
      }).decision,
    ).toBe('allow')

    // Non-Full-access modes keep production, high-risk, batch > 3, plan, and unattended guardrails.
    expect(
      evaluateSshExecPolicy({
        mode: 'auto',
        unattended: false,
        servers: [prod],
        command: 'uptime',
      }).decision,
    ).toBe('ask')
    expect(
      evaluateSshExecPolicy({
        mode: 'auto',
        unattended: false,
        servers: [std],
        command: 'sudo rm -rf /etc/nginx/*',
      }).decision,
    ).toBe('ask')
    expect(
      evaluateSshExecPolicy({
        mode: 'auto',
        unattended: false,
        servers: [std, { ...std, id: 's2' }, { ...std, id: 's3' }, { ...std, id: 's4' }],
        command: 'uptime',
      }),
    ).toMatchObject({ decision: 'ask', defaultCanary: true })
    expect(
      evaluateSshExecPolicy({ mode: 'auto', unattended: false, servers: [std], command: 'uptime' })
        .decision,
    ).toBe('allow')
    expect(
      evaluateSshExecPolicy({ mode: 'plan', unattended: false, servers: [std], command: 'uptime' })
        .decision,
    ).toBe('deny')
    expect(
      evaluateSshExecPolicy({
        mode: 'auto',
        unattended: true,
        servers: [std],
        command: 'uptime',
      }).decision,
    ).toBe('deny')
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
      sessionMode: () => ({ mode: 'auto', unattended: false, agentName: 'Claude Code' }),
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
      sessionMode: () => ({ mode: 'auto', unattended: false, agentName: 'Codex' }),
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
      { serverId: 'prod-1', level: 'read', name: 'prod-1', permanent: false },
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
      { serverId: 'logs-02', level: 'exec', name: 'logs-02', permanent: true },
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
        sessionMode: () => ({ mode: 'full_access', unattended: true, agentName: 'Claude Code' }),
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
