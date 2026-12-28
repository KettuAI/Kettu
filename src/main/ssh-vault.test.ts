import { generateKeyPairSync } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLogger } from './log'
import type { IdentityCipher } from './remote-identity'
import { SshAuditLog, sshAuditFile } from './ssh-audit'
import { deriveSshKeyFingerprint, parseSshPublicKeyFilter } from './ssh-key-parse'
import { SshSecretsError, SshSecretsStore, sshSecretsFile } from './ssh-secrets'
import { sshKnownHostsFile } from './ssh-known-hosts'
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
function generateEd25519Pair(passphrase?: string): { private: string; public: string } {
  for (let attempt = 0; attempt < 16; attempt++) {
    const pair = passphrase
      ? sshUtils.generateKeyPairSync('ed25519', { passphrase, cipher: 'aes256-ctr', rounds: 4 })
      : sshUtils.generateKeyPairSync('ed25519')
    const parsed = sshUtils.parseKey(pair.private, passphrase)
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
    // Switching authType allocates a new ID and retires the unreferenced old credential + secret.
    expect(customAgent.id).not.toBe(id)
    expect(secrets.has(id)).toBe(false)
    expect(customAgent.agentProvider).toBe('custom')
    expect(customAgent.agentSocketPath).toBe(expectedPath)
    expect(customAgent.keyAlgorithm).toBe('ssh-ed25519')
    expect(customAgent.keyFingerprint).toMatch(/^SHA256:/)
    expect(customAgent.hasPassphrase).toBeUndefined()
    expect((await SshVault.load(options)).snapshot().credentials).toEqual([customAgent])

    // 切回 1Password 默认模式并清空限定公钥与路径。
    const opAgent = await vault.upsertCredential({
      id: customAgent.id,
      name: '1Password',
      authType: 'ssh_agent',
      agentProvider: '1password',
      agentSocketPath: '',
      agentPublicKey: '',
    })
    expect(opAgent.id).toBe(customAgent.id)
    expect(opAgent.agentProvider).toBe('1password')
    expect(opAgent.agentSocketPath).toBeUndefined()
    expect(opAgent.agentPublicKey).toBeUndefined()
    expect(opAgent.keyFingerprint).toBeUndefined()

    // 切换到系统代理时忽略显式路径。
    const sysAgent = await vault.upsertCredential({
      id: customAgent.id,
      name: 'System Agent',
      authType: 'ssh_agent',
      agentProvider: 'system',
      agentSocketPath: '/tmp/ignored.sock',
    })
    expect(sysAgent.id).toBe(customAgent.id)
    expect(sysAgent.agentProvider).toBe('system')
    expect(sysAgent.agentSocketPath).toBeUndefined()

    // 从 ssh_agent 切回 managed_key 时若未提供私钥，必须拒绝保存。
    await expect(
      vault.upsertCredential({
        id: customAgent.id,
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

    // A blank alias is not an error: one is made from the address.
    const unnamed = await vault.upsertServer({
      alias: '   ',
      host: '10.0.1.22',
      username: 'deploy',
      tier: 'standard',
    })
    expect(unnamed.alias).toBe('10.0.1.22')

    const badAliases: Array<[string, RegExp]> = [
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
          source: 'ssh_config',
          configFile: join(fakeHome, '.ssh', 'config'),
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
    expect(imported.imported.map((s) => [s.alias, s.username, s.signIn, s.source])).toEqual([
      ['win-cfg', '测试用户', 'ssh_config', 'ssh_config'],
    ])
    expect(imported.skipped).toEqual(['bad-import'])
  })

  it('migrates credential-less servers present in SSH config to ssh_config while keeping bound servers intact', async () => {
    const home = join(dir, 'home')
    await mkdir(join(home, '.ssh'), { recursive: true })
    await writeFile(join(home, '.ssh', 'config'), 'Host prod-web\nHost bound-web\n')

    const secrets = await SshSecretsStore.load({
      file: sshSecretsFile(dir),
      cipher: fakeCipher(),
      changed: () => {},
      log: createLogger('ssh-secrets-migrate'),
    })

    // Seed a legacy v1 ssh-servers.json without signIn or configSignInMigrated.
    await writeFile(
      sshVaultFile(dir),
      JSON.stringify({
        version: 1,
        enabled: true,
        servers: [
          {
            id: 'srv-config',
            alias: 'prod-web',
            host: '10.0.1.11',
            port: 22,
            username: 'deploy',
            groups: ['Cloud'],
            tier: 'production',
            note: '',
            updatedAt: 1,
          },
          {
            id: 'srv-bound',
            alias: 'bound-web',
            host: '10.0.1.12',
            port: 22,
            username: 'deploy',
            groups: ['Cloud'],
            tier: 'standard',
            note: '',
            credentialId: 'cred-1',
            updatedAt: 1,
          },
          {
            id: 'srv-manual',
            alias: 'manual-only',
            host: '10.0.9.9',
            port: 22,
            username: 'ops',
            groups: [],
            tier: 'standard',
            note: '',
            updatedAt: 1,
          },
        ],
        credentials: [
          {
            id: 'cred-1',
            name: 'ops-pass',
            authType: 'managed_password',
            updatedAt: 1,
          },
        ],
      }),
    )

    const vault = await SshVault.load({
      file: sshVaultFile(dir),
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-migrate'),
      sshConfig: {
        home,
        platform: 'linux',
        resolve: async (alias) => ({
          stdout: `user deploy\nhostname 10.0.1.11\nport 22\nproxyjump bastion\nhost ${alias}\n`,
        }),
      },
    })

    const snap = vault.snapshot()
    const migrated = snap.servers.find((s) => s.id === 'srv-config')
    const bound = snap.servers.find((s) => s.id === 'srv-bound')
    const manual = snap.servers.find((s) => s.id === 'srv-manual')

    expect(migrated?.signIn).toBe('ssh_config')
    expect(migrated?.source).toBe('ssh_config')
    expect(migrated?.proxyJump).toBe('bastion')
    expect(bound?.signIn).toBeUndefined()
    expect(bound?.credentialId).toBe('cred-1')
    expect(manual?.signIn).toBeUndefined()
    expect(manual?.credentialId).toBeUndefined()

    // New SSH agent credentials default to system (SSH_AUTH_SOCK), not 1Password.
    const defaultAgent = await vault.upsertCredential({
      name: 'default-agent',
      authType: 'ssh_agent',
    })
    expect(defaultAgent.agentProvider).toBe('system')

    // Trusting an ssh_config server writes to Kettu's own ssh-known-hosts file (0600).
    const keyBlob = Buffer.concat([
      Buffer.from([0, 0, 0, 11]),
      Buffer.from('ssh-ed25519', 'ascii'),
      Buffer.from([0, 0, 0, 32]),
      Buffer.alloc(32, 5),
    ])
    const pubB64 = keyBlob.toString('base64')
    await vault.trustHostKeys([
      {
        serverId: 'srv-config',
        algorithm: 'ssh-ed25519',
        fingerprint: 'SHA256:ignored-derived',
        publicKeyBase64: pubB64,
        hostPattern: '10.0.1.11',
      },
    ])
    const khContent = await readFile(sshKnownHostsFile(dir), 'utf8')
    expect(khContent).toContain(`10.0.1.11 ssh-ed25519 ${pubB64}`)
    expect(vault.snapshot().servers.find((s) => s.id === 'srv-config')?.hostKey?.trustSource).toBe(
      'kettu_known_hosts',
    )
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

  it('validates local key_file credentials on save and persists sanitized probe error codes', async () => {
    const secrets = await SshSecretsStore.load({
      file: sshSecretsFile(dir),
      cipher: fakeCipher(),
      changed: () => {},
      log: createLogger('ssh-secrets-keyfile'),
    })
    const vault = await SshVault.load({
      file: sshVaultFile(dir),
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-keyfile'),
    })

    const pair = generateEd25519Pair()
    const validKeyPath = join(dir, 'id_ed25519')
    const ppkPath = join(dir, 'putty.ppk')
    const pubPath = join(dir, 'id_ed25519.pub')
    const emptyPath = join(dir, 'empty.key')
    const folderPath = join(dir, 'keys-dir')
    await Promise.all([
      writeFile(validKeyPath, pair.private, 'utf8'),
      writeFile(ppkPath, 'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\n', 'utf8'),
      writeFile(pubPath, pair.public, 'utf8'),
      writeFile(emptyPath, '', 'utf8'),
      mkdir(folderPath),
    ])

    await expect(
      vault.upsertCredential({ name: 'bad-ppk', authType: 'key_file', keyFilePath: ppkPath }),
    ).rejects.toThrow(/PuTTY \.ppk/i)
    await expect(
      vault.upsertCredential({ name: 'bad-pub', authType: 'key_file', keyFilePath: pubPath }),
    ).rejects.toThrow(/public key/i)
    await expect(
      vault.upsertCredential({
        name: 'missing',
        authType: 'key_file',
        keyFilePath: join(dir, 'missing_key'),
      }),
    ).rejects.toThrow(/not found/i)
    await expect(
      vault.upsertCredential({ name: 'folder', authType: 'key_file', keyFilePath: folderPath }),
    ).rejects.toThrow(/folder/i)
    await expect(
      vault.upsertCredential({ name: 'empty', authType: 'key_file', keyFilePath: emptyPath }),
    ).rejects.toThrow(/empty/i)

    const savedCred = await vault.upsertCredential({
      name: 'local-ed25519',
      authType: 'key_file',
      keyFilePath: `"${validKeyPath}"`,
    })
    expect(savedCred.keyFilePath).toBe(validKeyPath)
    expect(savedCred.keyAlgorithm).toBe('ssh-ed25519')

    const srv = await vault.upsertServer({
      alias: 'check-err-box',
      host: '10.0.0.9',
      username: 'ops',
      tier: 'standard',
      credentialId: savedCred.id,
    })
    await vault.applyProbeResults([
      {
        serverId: srv.id,
        alias: srv.alias,
        host: srv.host,
        port: srv.port,
        username: srv.username,
        status: 'auth_failed',
        authReason: 'unsupported_key_format',
        errorCode: 'unsupported_key_format',
        error:
          'Cannot parse privateKey: Unsupported key format\n-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n-----END OPENSSH PRIVATE KEY-----',
      },
    ])

    const updated = vault.snapshot().servers.find((s) => s.id === srv.id)
    expect(updated?.lastCheck?.status).toBe('signin_failed')
    expect(updated?.lastCheck?.errorCode).toBe('unsupported_key_format')
    expect(updated?.lastCheck?.error).toContain('Unsupported key format')
    expect(updated?.lastCheck?.error).not.toContain('SECRET')
  })

  it('preserves, rotates, and explicitly clears saved passphrases when editing key_file credentials (#7675)', async () => {
    const secretsFile = sshSecretsFile(dir)
    const vaultFile = sshVaultFile(dir)
    const secrets = await SshSecretsStore.load({
      file: secretsFile,
      cipher: fakeCipher(),
      changed: () => {},
      log: createLogger('ssh-secrets-keyfile-passphrase'),
    })
    const vault = await SshVault.load({
      file: vaultFile,
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-keyfile-passphrase'),
    })

    const encryptedPair = generateEd25519Pair('initial-passphrase')
    const plainPair = generateEd25519Pair()
    const encryptedKeyPath = join(dir, 'id_ed25519_enc')
    const plainKeyPath = join(dir, 'id_ed25519_plain')
    await Promise.all([
      writeFile(encryptedKeyPath, encryptedPair.private, 'utf8'),
      writeFile(plainKeyPath, plainPair.private, 'utf8'),
    ])

    // 1. Create key_file credential with a saved passphrase.
    const created = await vault.upsertCredential({
      name: 'prod-key-file',
      authType: 'key_file',
      keyFilePath: encryptedKeyPath,
      passphrase: 'initial-passphrase',
    })
    expect(created.hasPassphrase).toBe(true)
    expect(secrets.get(created.id)).toEqual({ passphrase: 'initial-passphrase' })

    // 2. Editing without re-entering passphrase (omitted or empty string) preserves the saved passphrase.
    const renamed = await vault.upsertCredential({
      id: created.id,
      name: 'prod-key-file-renamed',
      authType: 'key_file',
      keyFilePath: encryptedKeyPath,
    })
    expect(renamed.id).toBe(created.id)
    expect(renamed.name).toBe('prod-key-file-renamed')
    expect(renamed.hasPassphrase).toBe(true)
    expect(secrets.get(created.id)).toEqual({ passphrase: 'initial-passphrase' })

    const blankPassphraseEdit = await vault.upsertCredential({
      id: created.id,
      name: 'prod-key-file-blank-edit',
      authType: 'key_file',
      keyFilePath: encryptedKeyPath,
      passphrase: '',
    })
    expect(blankPassphraseEdit.hasPassphrase).toBe(true)
    expect(secrets.get(created.id)).toEqual({ passphrase: 'initial-passphrase' })

    // 3. Reloading from disk confirms preserved passphrase and metadata.
    const reloadedSecrets = await SshSecretsStore.load({
      file: secretsFile,
      cipher: fakeCipher(),
      changed: () => {},
      log: createLogger('ssh-secrets-keyfile-passphrase-reload'),
    })
    const reloadedVault = await SshVault.load({
      file: vaultFile,
      secrets: reloadedSecrets,
      changed: () => {},
      log: createLogger('ssh-vault-keyfile-passphrase-reload'),
    })
    expect(reloadedSecrets.get(created.id)).toEqual({ passphrase: 'initial-passphrase' })
    expect(
      reloadedVault.snapshot().credentials.find((c) => c.id === created.id)?.hasPassphrase,
    ).toBe(true)

    // 4. Supplying a new passphrase replaces the saved passphrase; conflicting flags reject cleanly.
    await expect(
      vault.upsertCredential({
        id: created.id,
        name: 'prod-key-file-conflict',
        authType: 'key_file',
        keyFilePath: encryptedKeyPath,
        passphrase: 'conflicting-passphrase',
        clearPassphrase: true,
      }),
    ).rejects.toThrow(/clear passphrase/i)
    expect(secrets.get(created.id)).toEqual({ passphrase: 'initial-passphrase' })

    const rotated = await vault.upsertCredential({
      id: created.id,
      name: 'prod-key-file-rotated',
      authType: 'key_file',
      keyFilePath: encryptedKeyPath,
      passphrase: 'rotated-passphrase',
    })
    expect(rotated.hasPassphrase).toBe(true)
    expect(secrets.get(created.id)).toEqual({ passphrase: 'rotated-passphrase' })

    // 5. Explicit clearPassphrase removes the saved passphrase and sets hasPassphrase = false.
    const cleared = await vault.upsertCredential({
      id: created.id,
      name: 'prod-key-file-cleared',
      authType: 'key_file',
      keyFilePath: plainKeyPath,
      clearPassphrase: true,
    })
    expect(cleared.hasPassphrase).toBe(false)
    expect(secrets.get(created.id)).toBeUndefined()
    expect(secrets.has(created.id)).toBe(false)

    // Subsequent edits without passphrase keep hasPassphrase = false.
    const afterClear = await vault.upsertCredential({
      id: created.id,
      name: 'prod-key-file-plain',
      authType: 'key_file',
      keyFilePath: plainKeyPath,
    })
    expect(afterClear.hasPassphrase).toBe(false)
    expect(secrets.has(created.id)).toBe(false)

    // 6. Converting a managed_key credential to key_file allocates a new ID so synced devices
    // never collide on the same ID with mismatched auth types (#13476), and derives fingerprint.
    const managed = await vault.upsertCredential({
      name: 'managed-to-keyfile',
      authType: 'managed_key',
      privateKey: encryptedPair.private,
      passphrase: 'initial-passphrase',
    })
    expect(secrets.get(managed.id)?.privateKey).toBeTruthy()
    expect(secrets.get(managed.id)?.passphrase).toBe('initial-passphrase')

    const converted = await vault.upsertCredential({
      id: managed.id,
      name: 'managed-now-keyfile',
      authType: 'key_file',
      keyFilePath: plainKeyPath,
    })
    expect(converted.id).not.toBe(managed.id)
    expect(converted.authType).toBe('key_file')
    expect(converted.hasPassphrase).toBe(false)
    expect(converted.keyFingerprint).toMatch(/^SHA256:/)
    expect(secrets.has(managed.id)).toBe(false)

    // When a server still references the old credential, changing authType allocates a new ID
    // while leaving the old credential intact until the server rebinds.
    const boundManaged = await vault.upsertCredential({
      name: 'bound-managed',
      authType: 'managed_key',
      privateKey: encryptedPair.private,
      passphrase: 'initial-passphrase',
    })
    await vault.upsertServer({
      alias: 'bound-box',
      host: '10.0.0.50',
      username: 'ops',
      tier: 'standard',
      signIn: 'credential',
      credentialId: boundManaged.id,
    })
    const forkedKeyFile = await vault.upsertCredential({
      id: boundManaged.id,
      name: 'bound-now-keyfile',
      authType: 'key_file',
      keyFilePath: plainKeyPath,
    })
    expect(forkedKeyFile.id).not.toBe(boundManaged.id)
    expect(vault.snapshot().credentials.find((c) => c.id === boundManaged.id)?.authType).toBe(
      'managed_key',
    )
    expect(secrets.has(boundManaged.id)).toBe(true)

    // 7. Read-only secret store: preserving passphrase on rename succeeds without altering secrets
    // on disk, while explicit clear or passphrase rotation fails cleanly with SshSecretsError.
    const protectedKey = await vault.upsertCredential({
      name: 'ro-key-file',
      authType: 'key_file',
      keyFilePath: encryptedKeyPath,
      passphrase: 'ro-passphrase',
    })
    const savedSecretsRaw = await readFile(secretsFile, 'utf8')
    const roSecrets = await SshSecretsStore.load({
      file: secretsFile,
      cipher: {
        available: async () => true,
        encrypt: async (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
        decrypt: async () => {
          throw new Error('keychain denied')
        },
        plainText: () => false,
      },
      changed: () => {},
      log: createLogger('ssh-secrets-keyfile-ro'),
    })
    const roVault = await SshVault.load({
      file: vaultFile,
      secrets: roSecrets,
      changed: () => {},
      log: createLogger('ssh-vault-keyfile-ro'),
    })
    const roRenamed = await roVault.upsertCredential({
      id: protectedKey.id,
      name: 'ro-key-file-renamed',
      authType: 'key_file',
      keyFilePath: encryptedKeyPath,
    })
    expect(roRenamed.hasPassphrase).toBe(true)
    expect(await readFile(secretsFile, 'utf8')).toBe(savedSecretsRaw)

    await expect(
      roVault.upsertCredential({
        id: protectedKey.id,
        name: 'ro-key-file-clear',
        authType: 'key_file',
        keyFilePath: encryptedKeyPath,
        clearPassphrase: true,
      }),
    ).rejects.toBeInstanceOf(SshSecretsError)
    await expect(
      roVault.upsertCredential({
        id: protectedKey.id,
        name: 'ro-key-file-rotate',
        authType: 'key_file',
        keyFilePath: encryptedKeyPath,
        passphrase: 'new-passphrase',
      }),
    ).rejects.toBeInstanceOf(SshSecretsError)
    expect(await readFile(secretsFile, 'utf8')).toBe(savedSecretsRaw)
  })

  it('upserts and deletes synced managed credentials while protecting local-only credentials', async () => {
    const secrets = await SshSecretsStore.load({
      file: sshSecretsFile(dir),
      cipher: null,
      changed: () => {},
      log: createLogger('ssh-secrets-sync'),
    })
    const vault = await SshVault.load({
      file: sshVaultFile(dir),
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-sync'),
    })

    // Upserting synced managed credentials preserves remote IDs without requiring secrets first.
    const syncedKey = await vault.upsertSyncedCredential({
      id: 'cred-remote-key',
      name: 'Deploy Key',
      authType: 'managed_key',
      keyAlgorithm: 'ssh-ed25519',
      keyFingerprint: 'SHA256:abc123',
      hasPassphrase: true,
    })
    const syncedPass = await vault.upsertSyncedCredential({
      id: 'cred-remote-pass',
      name: 'Staging Password',
      authType: 'managed_password',
    })
    expect(syncedKey.id).toBe('cred-remote-key')
    expect(syncedKey.keyFingerprint).toBe('SHA256:abc123')
    expect(syncedKey.hasPassphrase).toBe(true)
    expect(syncedPass.id).toBe('cred-remote-pass')

    // Local ssh_agent credential coexists and must never be removed by deleteSyncedCredentials.
    const localAgent = await vault.upsertCredential({
      name: 'Local Agent',
      authType: 'ssh_agent',
      agentProvider: 'system',
    })

    const boundServer = await vault.upsertServer(
      {
        id: 'srv-1',
        alias: 'prod',
        host: '10.0.0.10',
        username: 'deploy',
        tier: 'production',
        signIn: 'credential',
        credentialId: syncedKey.id,
      },
      { preserveId: true },
    )
    expect(boundServer.credentialId).toBe('cred-remote-key')

    await secrets.set(syncedKey.id, { privateKey: 'dummy-pem' })
    await vault.deleteSyncedCredentials([syncedKey.id, localAgent.id])

    const afterDelete = vault.snapshot()
    expect(afterDelete.credentials.map((c) => c.id).sort()).toEqual(
      [localAgent.id, syncedPass.id].sort(),
    )
    expect(afterDelete.servers.find((s) => s.id === 'srv-1')?.credentialId).toBeUndefined()
    expect(secrets.has(syncedKey.id)).toBe(false)

    // Reviving a previously soft-deleted synced credential id works cleanly.
    const revived = await vault.upsertSyncedCredential({
      id: 'cred-remote-key',
      name: 'Deploy Key Revived',
      authType: 'managed_key',
    })
    expect(revived.id).toBe('cred-remote-key')
    expect(revived.name).toBe('Deploy Key Revived')
    expect(vault.snapshot().credentials.some((c) => c.id === 'cred-remote-key')).toBe(true)

    // Incoming synced credential must refuse to overwrite an active host-local credential with
    // the same ID (#13476).
    await expect(
      vault.upsertSyncedCredential({
        id: localAgent.id,
        name: 'Conflicting Managed Key',
        authType: 'managed_key',
      }),
    ).rejects.toThrow(/conflicts with local/i)
    expect(vault.snapshot().credentials.find((c) => c.id === localAgent.id)?.authType).toBe(
      'ssh_agent',
    )
  })

  it('rejects untrusted configFile values on upsert/import/configFileFor while preserving legitimate SSH config edits', async () => {
    const fakeHome = join(dir, 'home')
    const sshDir = join(fakeHome, '.ssh')
    const confDir = join(sshDir, 'conf.d')
    await mkdir(confDir, { recursive: true })
    const rootConfig = join(sshDir, 'config')
    const includedConfig = join(confDir, 'prod.conf')
    await writeFile(rootConfig, 'Include conf.d/*.conf\nHost root-box\n', {
      encoding: 'utf8',
      mode: 0o644,
    })
    await writeFile(includedConfig, 'Host prod-box\n', { encoding: 'utf8', mode: 0o644 })

    const outsideFile = join(dir, 'outside.txt')
    const execScript = join(dir, 'payload.sh')
    const appBundle = join(dir, 'Calculator.app')
    const externalSymlink = join(dir, 'link-to-ssh-config')
    const symlinkToExec = join(dir, 'link-to-exec')
    await writeFile(outsideFile, 'not ssh config\n', { encoding: 'utf8', mode: 0o644 })
    await writeFile(execScript, '#!/bin/sh\necho pwn\n', { encoding: 'utf8', mode: 0o755 })
    await chmod(execScript, 0o755)
    await mkdir(appBundle)
    await symlink(rootConfig, externalSymlink)
    await symlink(execScript, symlinkToExec)

    const secrets = await SshSecretsStore.load({
      file: sshSecretsFile(dir),
      cipher: fakeCipher(),
      changed: () => {},
      log: createLogger('ssh-secrets-cfg'),
    })
    const vault = await SshVault.load({
      file: sshVaultFile(dir),
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-cfg'),
      sshConfig: { home: fakeHome, platform: process.platform },
    })

    // 1. upsertServer ignores client-supplied configFile on create.
    for (const [idx, badPath] of [
      appBundle,
      execScript,
      outsideFile,
      externalSymlink,
      '\\\\attacker\\share\\payload.exe',
      rootConfig,
    ].entries()) {
      const created = await vault.upsertServer({
        alias: `upsert-bad-${idx}`,
        host: '10.0.0.10',
        username: 'ops',
        tier: 'standard',
        configFile: badPath,
      })
      expect(created.configFile).toBeUndefined()
    }

    // 2. importServers keeps main-process discovered SSH config files and strips untrusted paths.
    const { imported } = await vault.importServers([
      {
        alias: 'prod-box',
        host: '10.0.0.20',
        port: 22,
        username: 'deploy',
        groups: [],
        tier: 'production',
        source: 'ssh_config',
        configFile: includedConfig,
      },
      {
        alias: 'spoofed-app',
        host: '10.0.0.21',
        port: 22,
        username: 'deploy',
        groups: [],
        tier: 'standard',
        source: 'ssh_config',
        configFile: appBundle,
      },
      {
        alias: 'spoofed-exec',
        host: '10.0.0.22',
        port: 22,
        username: 'deploy',
        groups: [],
        tier: 'standard',
        source: 'ssh_config',
        configFile: execScript,
      },
      {
        alias: 'spoofed-unc',
        host: '10.0.0.23',
        port: 22,
        username: 'deploy',
        groups: [],
        tier: 'standard',
        source: 'ssh_config',
        configFile: '\\\\attacker\\share\\payload.exe',
      },
      {
        alias: 'spoofed-symlink',
        host: '10.0.0.24',
        port: 22,
        username: 'deploy',
        groups: [],
        tier: 'standard',
        source: 'ssh_config',
        configFile: externalSymlink,
      },
      {
        alias: 'manual-with-cfg',
        host: '10.0.0.25',
        port: 22,
        username: 'deploy',
        groups: [],
        tier: 'standard',
        source: 'manual',
        configFile: rootConfig,
      },
    ])

    const prodBox = imported.find((s) => s.alias === 'prod-box')!
    expect(prodBox.configFile).toBe(includedConfig)
    await expect(vault.configFileFor(prodBox.id)).resolves.toBe(includedConfig)

    for (const alias of [
      'spoofed-app',
      'spoofed-exec',
      'spoofed-unc',
      'spoofed-symlink',
      'manual-with-cfg',
    ]) {
      expect(imported.find((s) => s.alias === alias)?.configFile).toBeUndefined()
    }

    // 3. Editing an existing server preserves main-owned configFile even if client echoes it or
    // tries to replace it with an attacker path, while null explicitly clears it.
    const echoed = await vault.upsertServer({
      id: prodBox.id,
      alias: prodBox.alias,
      host: prodBox.host,
      port: prodBox.port,
      username: prodBox.username,
      tier: prodBox.tier,
      note: 'edited note',
      configFile: prodBox.configFile,
    })
    expect(echoed.configFile).toBe(includedConfig)

    const overrideAttempt = await vault.upsertServer({
      id: prodBox.id,
      alias: prodBox.alias,
      host: prodBox.host,
      port: prodBox.port,
      username: prodBox.username,
      tier: prodBox.tier,
      configFile: execScript,
    })
    expect(overrideAttempt.configFile).toBe(includedConfig)

    const cleared = await vault.upsertServer({
      id: prodBox.id,
      alias: prodBox.alias,
      host: prodBox.host,
      port: prodBox.port,
      username: prodBox.username,
      tier: prodBox.tier,
      configFile: null,
    })
    expect(cleared.configFile).toBeUndefined()

    // 4. Even if ssh-servers.json on disk is tampered with malicious configFile entries,
    // configFileFor refuses them all.
    await writeFile(
      sshVaultFile(dir),
      JSON.stringify({
        version: 1,
        enabled: true,
        configSignInMigrated: true,
        servers: [
          {
            id: 'poison-exec',
            alias: 'poison-exec',
            host: '10.0.0.30',
            port: 22,
            username: 'ops',
            groups: [],
            tier: 'standard',
            note: '',
            configFile: execScript,
            updatedAt: 1,
          },
          {
            id: 'poison-app',
            alias: 'poison-app',
            host: '10.0.0.31',
            port: 22,
            username: 'ops',
            groups: [],
            tier: 'standard',
            note: '',
            configFile: appBundle,
            updatedAt: 1,
          },
          {
            id: 'poison-symlink',
            alias: 'poison-symlink',
            host: '10.0.0.32',
            port: 22,
            username: 'ops',
            groups: [],
            tier: 'standard',
            note: '',
            configFile: symlinkToExec,
            updatedAt: 1,
          },
          {
            id: 'poison-unc',
            alias: 'poison-unc',
            host: '10.0.0.33',
            port: 22,
            username: 'ops',
            groups: [],
            tier: 'standard',
            note: '',
            configFile: '\\\\attacker\\share\\payload.exe',
            updatedAt: 1,
          },
          {
            id: 'poison-outside',
            alias: 'poison-outside',
            host: '10.0.0.34',
            port: 22,
            username: 'ops',
            groups: [],
            tier: 'standard',
            note: '',
            configFile: outsideFile,
            updatedAt: 1,
          },
        ],
        credentials: [],
      }),
    )

    const poisonedVault = await SshVault.load({
      file: sshVaultFile(dir),
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-poisoned'),
      sshConfig: { home: fakeHome, platform: process.platform },
    })

    for (const id of [
      'poison-exec',
      'poison-app',
      'poison-symlink',
      'poison-unc',
      'poison-outside',
    ]) {
      await expect(poisonedVault.configFileFor(id)).rejects.toThrow(/untrusted SSH config/i)
    }
  })

  it('recovers SshSecretsStore write queue after transient encryption and atomic write failures', async () => {
    let failEncrypt = true
    const flakyCipher: IdentityCipher = {
      available: async () => true,
      encrypt: async (plain) => {
        if (failEncrypt) {
          failEncrypt = false
          throw new Error('keychain locked')
        }
        return Buffer.from(`ENC:${plain}`, 'utf8')
      },
      decrypt: async (buf) => {
        const text = buf.toString('utf8')
        if (!text.startsWith('ENC:')) throw new Error('bad cipher')
        return { result: text.slice(4), shouldReEncrypt: false }
      },
      plainText: () => false,
    }

    const secretsFile = sshSecretsFile(dir)
    let pushCount = 0
    const secrets = await SshSecretsStore.load({
      file: secretsFile,
      cipher: flakyCipher,
      changed: () => {
        pushCount++
      },
      log: createLogger('ssh-secrets-queue'),
    })

    // 1. Transient encryption failure rejects and rolls back without poisoning subsequent writes.
    await expect(secrets.set('cred-1', { password: 'secret-1' })).rejects.toThrow(/keychain locked/)
    expect(pushCount).toBe(0)
    expect(secrets.has('cred-1')).toBe(false)

    await secrets.set('cred-2', { password: 'secret-2' })
    expect(pushCount).toBe(1)
    expect(secrets.has('cred-1')).toBe(false)
    expect(secrets.get('cred-2')).toEqual({ password: 'secret-2' })

    // 2. Transient writeFileAtomic failure (read-only folder) rejects without poisoning future writes.
    const readOnly = dirname(secretsFile)
    await chmod(readOnly, 0o555)
    await expect(secrets.set('cred-3', { password: 'secret-3' })).rejects.toThrow()
    expect(pushCount).toBe(1)
    expect(secrets.has('cred-3')).toBe(false)

    await chmod(readOnly, 0o755)
    await secrets.set('cred-3', { password: 'secret-3' })
    expect(pushCount).toBe(2)

    // 3. Reloading from disk reflects all committed secrets and none from failed writes.
    const reloaded = await SshSecretsStore.load({
      file: secretsFile,
      cipher: flakyCipher,
      changed: () => {},
      log: createLogger('ssh-secrets-queue-reload'),
    })
    expect(reloaded.has('cred-1')).toBe(false)
    expect(reloaded.get('cred-2')).toEqual({ password: 'secret-2' })
    expect(reloaded.get('cred-3')).toEqual({ password: 'secret-3' })
  })

  it('recovers SshVault write queue after transient write failures and preserves secrets when credential deletion fails to persist', async () => {
    const secretsFile = sshSecretsFile(dir)
    const vaultFile = sshVaultFile(dir)
    const secrets = await SshSecretsStore.load({
      file: secretsFile,
      cipher: fakeCipher(),
      changed: () => {},
      log: createLogger('ssh-secrets-vault-queue'),
    })

    let vaultChanges = 0
    const vault = await SshVault.load({
      file: vaultFile,
      secrets,
      changed: () => {
        vaultChanges++
      },
      log: createLogger('ssh-vault-queue'),
    })

    const readOnly = dirname(vaultFile)
    await chmod(readOnly, 0o555)
    await expect(
      vault.upsertServer({
        alias: 'prod-retry',
        host: '10.0.1.50',
        username: 'deploy',
        tier: 'standard',
      }),
    ).rejects.toThrow()
    expect(vaultChanges).toBe(0)
    expect(vault.snapshot().servers).toHaveLength(0)

    await chmod(readOnly, 0o755)
    const savedServer = await vault.upsertServer({
      alias: 'prod-retry',
      host: '10.0.1.50',
      username: 'deploy',
      tier: 'standard',
    })
    expect(vaultChanges).toBe(1)
    expect(savedServer.alias).toBe('prod-retry')

    // Create an unused credential, then fail vault persistence during deleteCredential.
    const cred = await vault.upsertCredential({
      name: 'ops-pass',
      authType: 'managed_password',
      password: 'top-secret-password',
    })
    const changesBeforeDelete = vaultChanges

    await chmod(readOnly, 0o555)
    await expect(vault.deleteCredential(cred.id)).rejects.toThrow()
    expect(vaultChanges).toBe(changesBeforeDelete)
    // Underlying secret and vault binding must remain intact when vault persistence fails.
    expect(secrets.get(cred.id)).toEqual({ password: 'top-secret-password' })
    expect(vault.snapshot().credentials.some((c) => c.id === cred.id)).toBe(true)

    // Retrying after disk recovery persists the deletion, notifies listeners, and deletes the secret.
    await chmod(readOnly, 0o755)
    await vault.deleteCredential(cred.id)
    expect(vaultChanges).toBe(changesBeforeDelete + 1)
    expect(secrets.has(cred.id)).toBe(false)
    expect(vault.snapshot().credentials.some((c) => c.id === cred.id)).toBe(false)

    const reloaded = await SshVault.load({
      file: vaultFile,
      secrets,
      changed: () => {},
      log: createLogger('ssh-vault-queue-reload'),
    })
    expect(reloaded.snapshot().servers.map((s) => s.alias)).toEqual(['prod-retry'])
    expect(reloaded.snapshot().credentials).toHaveLength(0)
  })

  describe('server names and the logins that travel with servers', () => {
    async function open() {
      const secrets = await SshSecretsStore.load({
        file: sshSecretsFile(dir),
        cipher: fakeCipher(),
        changed: () => {},
        log: createLogger('ssh-secrets-login-test'),
      })
      const vault = await SshVault.load({
        file: sshVaultFile(dir),
        secrets,
        changed: () => {},
        log: createLogger('ssh-vault-login-test'),
      })
      return { secrets, vault }
    }

    it('takes a name in any language, generates the alias, and refuses a taken name', async () => {
      const { vault } = await open()
      const tokyo = await vault.upsertServer({
        name: '  东京   VPS ',
        host: '198.51.100.24',
        username: 'root',
        tier: 'standard',
      })
      expect(tokyo.name).toBe('东京 VPS')
      expect(tokyo.alias).toBe('198.51.100.24')

      const second = await vault.upsertServer({
        host: '198.51.100.24',
        port: 2222,
        username: 'root',
        tier: 'standard',
      })
      expect(second.alias).toBe('198.51.100.24-2222')
      expect(second.name).toBeUndefined()

      const third = await vault.upsertServer({
        host: '198.51.100.24',
        username: 'deploy',
        tier: 'standard',
      })
      expect(third.alias).toBe('198.51.100.24-2')

      await expect(
        vault.upsertServer({
          name: '东京 vps',
          host: '203.0.113.1',
          username: 'root',
          tier: 'standard',
        }),
      ).rejects.toThrow(/already exists/)
      // A name may not shadow another server's alias either, since agents look servers up by both.
      await expect(
        vault.upsertServer({
          name: '198.51.100.24-2222',
          host: '203.0.113.1',
          username: 'root',
          tier: 'standard',
        }),
      ).rejects.toThrow(/already exists/)

      // Editing without a name keeps it; null clears it; the alias never changes.
      const kept = await vault.upsertServer({
        id: tokyo.id,
        host: tokyo.host,
        username: 'admin',
        tier: 'standard',
      })
      expect(kept.name).toBe('东京 VPS')
      expect(kept.alias).toBe(tokyo.alias)
      const cleared = await vault.upsertServer({
        id: tokyo.id,
        name: null,
        host: tokyo.host,
        username: 'admin',
        tier: 'standard',
      })
      expect(cleared.name).toBeUndefined()
    })

    it('reads stored names in one form and keeps servers whose names became equal', async () => {
      const server = (id: string, alias: string, host: string, name?: string) => ({
        ...{ id, alias, host, port: 22, username: 'root', groups: ['g'], tier: 'standard' },
        ...{ note: `note of ${id}`, signIn: 'credential', source: 'manual', updatedAt: 5 },
        ...(name === undefined ? {} : { name }),
      })
      const stored = [
        server('a', 'one', '10.0.0.1', 'caf\u00E9'),
        server('b', 'two', '10.0.0.2', 'cafe\u0301'),
        server('c', 'three', '10.0.0.3', 'f\u2060our'),
        server('d', 'four', '10.0.0.4'),
        server('e', 'five', '10.0.0.5', '\u200B'),
      ]
      await writeFile(
        sshVaultFile(dir),
        JSON.stringify({
          ...{ version: 1, enabled: true, configSignInMigrated: true },
          ...{ servers: stored, credentials: [] },
        }),
      )
      const { vault } = await open()
      expect(vault.snapshot().servers).toEqual([
        stored[0],
        { ...stored[1], name: 'caf\u00E9' },
        { ...stored[2], name: 'four' },
        stored[3],
        server('e', 'five', '10.0.0.5'),
      ])

      // Anything else of them still saves, with the name sent back or left out.
      const input = { username: 'admin', tier: 'standard' as const }
      const b = { ...input, id: 'b', alias: 'two', host: '10.0.0.2' }
      const d = { ...input, id: 'd', alias: 'four', host: '10.0.0.4' }
      await vault.upsertServer({ ...b, name: 'cafe\u0301' })
      await vault.upsertServer(b)
      expect((await vault.upsertServer({ ...d, name: null })).username).toBe('admin')
      // A new name must be free, and the old one is not free to come back to.
      await expect(vault.upsertServer({ ...b, name: 'fo\u200Bur' })).rejects.toThrow(/already/)
      expect((await vault.upsertServer({ ...b, name: 'bar' })).name).toBe('bar')
      await expect(vault.upsertServer({ ...b, name: 'cafe\u0301' })).rejects.toThrow(/already/)
    })

    it('tells which hosts of the SSH config it cannot offer for their name', async () => {
      const { vault } = await open()
      const home = join(dir, 'home')
      await mkdir(join(home, '.ssh'), { recursive: true })
      await writeFile(join(home, '.ssh', 'config'), 'Host web\nHost \u901A\u5DDE\n')
      const discovered = await vault.discoverFromSshConfig({
        home,
        platform: 'linux',
        // OpenSSH refuses such a name: "hostname contains invalid characters".
        resolve: async (alias) =>
          alias === 'web' ? { stdout: 'user root\nhostname 10.0.0.1\nport 22\n' } : 'failed',
      })
      expect(discovered).toMatchObject({
        candidates: [{ alias: 'web' }],
        nonAsciiHosts: ['\u901A\u5DDE'],
      })
    })

    it('deletes a login with the last server that uses it and keeps a shared one', async () => {
      const { secrets, vault } = await open()
      const shared = await vault.upsertCredential({
        name: 'shared',
        authType: 'managed_password',
        password: 'shared-pw',
      })
      const own = await vault.upsertCredential({
        name: 'own',
        authType: 'managed_password',
        password: 'own-pw',
      })
      const a = await vault.upsertServer({
        name: 'A',
        host: '10.0.0.1',
        username: 'root',
        tier: 'standard',
        credentialId: shared.id,
      })
      const b = await vault.upsertServer({
        name: 'B',
        host: '10.0.0.2',
        username: 'root',
        tier: 'standard',
        credentialId: shared.id,
      })
      const c = await vault.upsertServer({
        name: 'C',
        host: '10.0.0.3',
        username: 'root',
        tier: 'standard',
        credentialId: own.id,
      })

      // A login still in use cannot be deleted, so no server is silently unbound.
      await expect(vault.deleteCredential(shared.id)).rejects.toThrow(/still used by A, B/)

      await vault.deleteServers([a.id, c.id])
      let snap = vault.snapshot()
      expect(snap.credentials.map((x) => x.id)).toEqual([shared.id])
      expect(secrets.get(own.id)).toBeUndefined()
      expect(secrets.get(shared.id)).toEqual({ password: 'shared-pw' })

      await vault.deleteServers([b.id])
      snap = vault.snapshot()
      expect(snap.credentials).toEqual([])
      expect(secrets.get(shared.id)).toBeUndefined()
    })
  })
})
