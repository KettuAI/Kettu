import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLogger } from './log'
import type { IdentityCipher } from './remote-identity'
import { SshAuditLog, sshAuditFile } from './ssh-audit'
import {
  SshSecretsStore,
  deriveSshKeyFingerprint,
  parseSshPublicKeyFilter,
  sshSecretsFile,
} from './ssh-secrets'
import { SshVault, isSshAgentSocketPath, sshVaultFile } from './ssh-vault'
import { utils as sshUtils } from 'ssh2'

function fakeCipher(): IdentityCipher {
  return {
    available: async () => true,
    encrypt: async (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
    decrypt: async (buf) => {
      const text = buf.toString('utf8')
      if (!text.startsWith('ENC:')) throw new Error('bad cipher')
      return { result: text.slice(4), shouldReEncrypt: false }
    },
    plainText: () => false,
  }
}

/**
 * 生成公钥/私钥均完整的 Ed25519 测试密钥对，规避 ssh2@1.17.0 `lib/keygen.js`
 * 在公钥首字节为 0x00 时（约 1/256 概率）误裁为 31 字节导致公私钥均畸形的上游缺陷。
 */
function generateEd25519Pair(): { private: string; public: string } {
  for (let attempt = 0; attempt < 16; attempt++) {
    const pair = sshUtils.generateKeyPairSync('ed25519')
    const parsed = sshUtils.parseKey(pair.private)
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) return pair
  }
  throw new Error('Failed to generate a valid OpenSSH ed25519 test key pair')
}

describe('SshVault, SshSecretsStore and SshAuditLog', () => {
  let dir = ''

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-ssh-vault-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('encrypts secrets with 0600 permissions, derives key fingerprint, and keeps snapshots secret-free', async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    const derived = deriveSshKeyFingerprint(privateKey)
    expect(derived.fingerprint).toMatch(/^SHA256:/)

    let pushed = 0
    const secrets = await SshSecretsStore.load({
      file: sshSecretsFile(dir),
      cipher: fakeCipher(),
      changed: () => {
        pushed++
      },
      log: createLogger('ssh-secrets-test'),
    })

    const vault = await SshVault.load({
      file: sshVaultFile(dir),
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-test'),
    })

    const cred = await vault.upsertCredential({
      name: 'prod-ops-key',
      authType: 'managed_key',
      privateKey,
    })
    expect(cred.keyFingerprint).toBe(derived.fingerprint)
    expect(pushed).toBe(1)

    const rawSecretFile = await readFile(sshSecretsFile(dir), 'utf8')
    expect(rawSecretFile).not.toContain('BEGIN RSA PRIVATE KEY')
    expect((await stat(sshSecretsFile(dir))).mode & 0o777).toBe(0o600)

    const bastion = await vault.upsertServer({
      alias: 'bastion-prod',
      host: '203.0.113.10',
      username: 'jump',
      tier: 'production',
      groups: ['infra'],
      credentialId: cred.id,
    })
    const web = await vault.upsertServer({
      alias: 'prod-web-01',
      host: '10.0.1.11',
      username: 'deploy',
      tier: 'production',
      groups: ['prod-web'],
      jumpServerId: bastion.id,
      credentialId: cred.id,
    })

    // Snapshot is automatically enabled on first server and contains no private key material.
    const snap = vault.snapshot()
    expect(snap.enabled).toBe(true)
    expect(snap.plainTextSecrets).toBe(false)
    expect(snap.servers.map((s) => s.alias)).toEqual(['bastion-prod', 'prod-web-01'])
    expect(JSON.stringify(snap)).not.toContain('BEGIN RSA PRIVATE KEY')

    // Changing endpoint clears trusted hostKey.
    await vault.trustHostKeys([
      { serverId: web.id, algorithm: 'ssh-ed25519', fingerprint: 'SHA256:abc123' },
    ])
    expect(vault.snapshot().servers.find((s) => s.id === web.id)?.hostKey?.fingerprint).toBe(
      'SHA256:abc123',
    )
    await vault.upsertServer({
      id: web.id,
      alias: 'prod-web-01',
      host: '10.0.1.99',
      username: 'deploy',
      tier: 'production',
      groups: ['prod-web'],
      jumpServerId: bastion.id,
      credentialId: cred.id,
    })
    expect(vault.snapshot().servers.find((s) => s.id === web.id)?.hostKey).toBeUndefined()

    // Deleting bastion clears dangling jumpServerId on web.
    await vault.deleteServers([bastion.id])
    expect(vault.snapshot().servers.find((s) => s.id === web.id)?.jumpServerId).toBeUndefined()
  })

  it('validates SSH agent socket paths across platforms and parses public key filters safely', () => {
    expect(
      isSshAgentSocketPath(
        '~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock',
        'darwin',
      ),
    ).toBe(true)
    expect(isSshAgentSocketPath('/run/user/1000/ssh-agent.sock', 'linux')).toBe(true)
    expect(isSshAgentSocketPath('relative.sock', 'linux')).toBe(false)
    expect(isSshAgentSocketPath('/tmp/a\0b.sock', 'linux')).toBe(false)
    expect(isSshAgentSocketPath(String.raw`\\.\pipe\openssh-ssh-agent`, 'win32')).toBe(true)
    expect(isSshAgentSocketPath('//./pipe/openssh-ssh-agent', 'win32')).toBe(true)
    expect(isSshAgentSocketPath('/tmp/agent.sock', 'win32')).toBe(false)

    // 支持 OpenSSH 公钥与 SHA256 指纹，并拒绝误贴私钥 PEM。
    const pair = generateEd25519Pair()
    const parsedFromPub = parseSshPublicKeyFilter(pair.public)
    expect(parsedFromPub.algorithm).toBe('ssh-ed25519')
    expect(parsedFromPub.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)

    const parsedFromFp = parseSshPublicKeyFilter(`sha256:${parsedFromPub.fingerprint.slice(7)}=`)
    expect(parsedFromFp).toEqual({
      normalized: parsedFromPub.fingerprint,
      fingerprint: parsedFromPub.fingerprint,
    })

    expect(() => parseSshPublicKeyFilter(pair.private)).toThrow(/not a private key/i)
    expect(() => parseSshPublicKeyFilter('SHA256:short')).toThrow(/Invalid SHA256/i)
    expect(() => parseSshPublicKeyFilter('not-a-valid-key')).toThrow(/Invalid SSH public key/i)
  })

  it('persists SSH agent credentials with presets, quoted paths, optional public key pinning, and secret cleanup', async () => {
    const secrets = await SshSecretsStore.load({
      file: sshSecretsFile(dir),
      cipher: fakeCipher(),
      changed: () => {},
      log: createLogger('ssh-secrets-test'),
    })
    const options = {
      file: sshVaultFile(dir),
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-test'),
    }
    const vault = await SshVault.load(options)
    const { id } = await vault.upsertCredential({
      name: 'deploy',
      authType: 'managed_password',
      password: 'test-password',
    })

    // 自定义路径非法或误贴私钥时，校验失败且不清理原有密文。
    await expect(
      vault.upsertCredential({
        id,
        name: 'deploy',
        authType: 'ssh_agent',
        agentProvider: 'custom',
        agentSocketPath: 'relative.sock',
      }),
    ).rejects.toThrow(/SSH agent socket path/i)
    expect(secrets.has(id)).toBe(true)

    const pair = generateEd25519Pair()
    await expect(
      vault.upsertCredential({
        id,
        name: 'deploy',
        authType: 'ssh_agent',
        agentProvider: '1password',
        agentPublicKey: pair.private,
      }),
    ).rejects.toThrow(/not a private key/i)
    expect(secrets.has(id)).toBe(true)

    // 切换到自定义 SSH Agent 并带双引号路径和限定公钥：自动剥离引号并删除旧密码密文。
    const rawQuotedPath =
      process.platform === 'win32'
        ? `"//./pipe/kettu-test"`
        : `"~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"`
    const expectedPath =
      process.platform === 'win32'
        ? '//./pipe/kettu-test'
        : '~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock'
    const customAgent = await vault.upsertCredential({
      id,
      name: 'deploy',
      authType: 'ssh_agent',
      agentProvider: 'custom',
      agentSocketPath: rawQuotedPath,
      agentPublicKey: pair.public,
    })
    expect(secrets.has(id)).toBe(false)
    expect(customAgent.agentProvider).toBe('custom')
    expect(customAgent.agentSocketPath).toBe(expectedPath)
    expect(customAgent.keyAlgorithm).toBe('ssh-ed25519')
    expect(customAgent.keyFingerprint).toMatch(/^SHA256:/)
    expect(customAgent.hasPassphrase).toBeUndefined()
    expect((await SshVault.load(options)).snapshot().credentials).toEqual([customAgent])

    // 切回 1Password 默认模式并清空限定公钥与路径。
    const opAgent = await vault.upsertCredential({
      id,
      name: '1Password',
      authType: 'ssh_agent',
      agentProvider: '1password',
      agentSocketPath: '',
      agentPublicKey: '',
    })
    expect(opAgent.agentProvider).toBe('1password')
    expect(opAgent.agentSocketPath).toBeUndefined()
    expect(opAgent.agentPublicKey).toBeUndefined()
    expect(opAgent.keyFingerprint).toBeUndefined()

    // 切换到系统代理时忽略显式路径。
    const sysAgent = await vault.upsertCredential({
      id,
      name: 'System Agent',
      authType: 'ssh_agent',
      agentProvider: 'system',
      agentSocketPath: '/tmp/ignored.sock',
    })
    expect(sysAgent.agentProvider).toBe('system')
    expect(sysAgent.agentSocketPath).toBeUndefined()

    // 从 ssh_agent 切回 managed_key 时若未提供私钥，必须拒绝保存。
    await expect(
      vault.upsertCredential({
        id,
        name: 'System Agent',
        authType: 'managed_key',
      }),
    ).rejects.toThrow(/Private key PEM is required/i)
  })

  it('persists Unicode SSH usernames across upsert, ssh-config discovery and batch import while rejecting unsafe ones', async () => {
    const secrets = await SshSecretsStore.load({
      file: sshSecretsFile(dir),
      cipher: fakeCipher(),
      changed: () => {},
      log: createLogger('ssh-secrets-test'),
    })
    const vault = await SshVault.load({
      file: sshVaultFile(dir),
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-test'),
    })

    const saved = await vault.upsertServer({
      alias: 'win-dev',
      host: '10.0.1.20',
      username: '张三',
      tier: 'standard',
    })
    expect(saved.username).toBe('张三')

    const badAliases: Array<[string, RegExp]> = [
      ['   ', /Server alias is required/],
      ['生产服务器', /Invalid server alias "生产服务器": .*non-ASCII/],
      ['prod web', /Invalid server alias "prod web": .*spaces are not allowed/],
      ['prod@01', /Invalid server alias "prod@01": .*unsupported characters/],
      ['-prod', /Invalid server alias "-prod": .*must start with an ASCII letter or digit/],
      ['a'.repeat(65), /must be at most 64 characters/],
    ]
    for (const [badAlias, expectedMessage] of badAliases) {
      await expect(
        vault.upsertServer({
          alias: badAlias,
          host: '10.0.1.21',
          username: 'deploy',
          tier: 'standard',
        }),
      ).rejects.toThrow(expectedMessage)
    }

    for (const badUsername of [
      '-oProxyCommand=id',
      '张 三',
      '张三\u0000',
      'root;id',
      'user@host',
    ]) {
      await expect(
        vault.upsertServer({
          alias: 'bad-host',
          host: '10.0.1.21',
          username: badUsername,
          tier: 'standard',
        }),
      ).rejects.toThrow(/Invalid username/)
    }

    // Reload from disk to verify UTF-8 persistence.
    const reloaded = await SshVault.load({
      file: sshVaultFile(dir),
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-test'),
    })
    expect(reloaded.snapshot().servers.find((s) => s.alias === 'win-dev')?.username).toBe('张三')

    // Discovery from ~/.ssh/config retains Unicode usernames and drops unsafe ones.
    const fakeHome = join(dir, 'home')
    await mkdir(join(fakeHome, '.ssh'), { recursive: true })
    await writeFile(join(fakeHome, '.ssh', 'config'), 'Host win-cfg\nHost bad-cfg\n', 'utf8')
    const discovered = await reloaded.discoverFromSshConfig({
      home: fakeHome,
      platform: 'linux',
      resolve: async (alias) => {
        if (alias === 'win-cfg') {
          return { stdout: 'user 测试用户\nhostname 10.0.1.25\nport 22\n' }
        }
        return { stdout: 'user -oProxyCommand=id\nhostname 10.0.1.26\nport 22\n' }
      },
    })
    expect(discovered).toEqual({
      state: 'ok',
      candidates: [
        {
          alias: 'win-cfg',
          host: '10.0.1.25',
          port: 22,
          username: '测试用户',
          groups: [],
          tier: 'standard',
          alreadyAdded: false,
        },
      ],
    })

    const imported = await reloaded.importServers([
      ...(discovered.state === 'ok' ? discovered.candidates : []),
      {
        alias: 'bad-import',
        host: '10.0.1.27',
        port: 22,
        username: '张 三',
        groups: [],
        tier: 'standard',
      },
    ])
    expect(imported.imported.map((s) => [s.alias, s.username])).toEqual([['win-cfg', '测试用户']])
    expect(imported.skipped).toEqual(['bad-import'])
  })

  it('appends and queries local SSH audit records in reverse chronological order', async () => {
    const audit = new SshAuditLog(sshAuditFile(dir), createLogger('ssh-audit-test'))
    const now = Date.now()
    await audit.append({
      id: 'a1',
      timestamp: now - 1000,
      hostName: 'This Mac',
      sessionId: 's1',
      agentName: 'Claude Code',
      action: 'grant',
      servers: ['prod-web-01'],
      tier: 'production',
      summary: 'Read-only lease · 30 min',
      approvedByDevice: 'iPhone',
      ok: true,
    })
    await audit.append({
      id: 'a2',
      timestamp: now,
      hostName: 'This Mac',
      sessionId: 's1',
      agentName: 'Claude Code',
      action: 'exec',
      servers: ['prod-web-01'],
      tier: 'production',
      command: 'nginx -t',
      summary: 'exit 0',
      exitCodes: { 'prod-web-01': 0 },
      approvedByDevice: 'This Mac',
      ok: true,
    })

    const all = await audit.query()
    expect(all.map((r) => r.id)).toEqual(['a2', 'a1'])
    const onlyExec = await audit.query({ action: 'exec', query: 'nginx' })
    expect(onlyExec).toHaveLength(1)
    expect(onlyExec[0]?.id).toBe('a2')
  })
})
