import { describe, expect, it, vi } from 'vitest'
import enSettings from './locales/en/settings.json'
import enSsh from './locales/en/ssh.json'
import zhSettings from './locales/zh-CN/settings.json'
import zhSsh from './locales/zh-CN/ssh.json'
import {
  applySshLoginChange,
  buildSshRevokeLeaseParams,
  findDuplicateSshServer,
  findSshServerBySelector,
  findSshServerNameConflict,
  generateSshServerAlias,
  MAX_SSH_SERVER_NAME_CHARS,
  normalizeSshServerName,
  parseSshAddressInput,
  parseSshPasteList,
  remainingSshPasteList,
  rollbackCreatedSshLogin,
  sshLoginUsage,
  sshServerDisplayName,
  sshServersCalled,
  classifySshProbeError,
  formatSshDialogError,
  hasSshAddressScheme,
  isLikelySecretFile,
  isSshCredentialErrorCode,
  isValidSshAgentProvider,
  isValidSshAlias,
  isValidSshHost,
  isValidSshUsername,
  MAX_SSH_ALIAS_CHARS,
  MIN_SSH_LOCAL_FORWARD_PORT,
  normalizeSshAgentSocketPath,
  normalizeSshForwardRemoteHost,
  normalizeSshKeyFilePath,
  parseSshCsvBatch,
  resolveSshTargets,
  sanitizeSshRawError,
  sshAliasErrorMessage,
  validateJumpChain,
  validateManualSshServerInput,
  validateSshAlias,
  validateSshCommand,
  validateSshForwardLocalPort,
  type ManagedSshServer,
  type SshAliasError,
  type SshProbeErrorCode,
} from './ssh-vault'

function server(
  partial: Partial<ManagedSshServer> & { id: string; alias: string },
): ManagedSshServer {
  return {
    host: '10.0.0.1',
    port: 22,
    username: 'ops',
    groups: [],
    tier: 'standard',
    note: '',
    updatedAt: 1,
    ...partial,
  }
}

describe('ssh-vault shared helpers', () => {
  it('validates jump host chains against self-references, cycles and max hops', () => {
    const a = server({ id: 'a', alias: 'hop-1' })
    const b = server({ id: 'b', alias: 'hop-2', jumpServerId: 'a' })
    const c = server({ id: 'c', alias: 'hop-3', jumpServerId: 'b' })
    const d = server({ id: 'd', alias: 'hop-4', jumpServerId: 'c' })

    expect(validateJumpChain([a, b, c], 'a', 'a')).toMatch(/itself/i)
    expect(validateJumpChain([a, b, c], 'a', 'c')).toMatch(/cycle/i)
    expect(validateJumpChain([a, b, c], undefined, 'c')).toBeNull()
    expect(validateJumpChain([a, b, c, d], undefined, 'd')).toMatch(/exceed 3 hops/i)
  })

  it('rejects invisible disguise control characters in SSH commands', () => {
    expect(validateSshCommand('nginx -t && systemctl reload nginx')).toBeNull()
    expect(validateSshCommand('   ')).toMatch(/empty/i)
    expect(validateSshCommand(`ls\u200B -la`)).toMatch(/control characters/i)
    expect(validateSshCommand(`echo \u202Ehello`)).toMatch(/control characters/i)
  })

  it('flags likely secret file paths', () => {
    expect(isLikelySecretFile('/var/log/nginx/error.log')).toBe(false)
    expect(isLikelySecretFile('/srv/app/.env.production')).toBe(true)
    expect(isLikelySecretFile('/home/deploy/.ssh/id_ed25519')).toBe(true)
  })

  it('validates SSH server aliases with specific error codes and descriptive messages', () => {
    for (const valid of ['a', '0', 'prod-web-01', 'A_b.c-1', 'a'.repeat(MAX_SSH_ALIAS_CHARS)]) {
      expect(validateSshAlias(valid), `expected valid: ${JSON.stringify(valid)}`).toBeNull()
      expect(isValidSshAlias(valid)).toBe(true)
    }

    const cases: Array<[string, SshAliasError, RegExp]> = [
      ['', 'empty', /required/i],
      ['测试服务器', 'nonAscii', /non-ASCII/i],
      ['测试 服务器', 'nonAscii', /non-ASCII/i],
      ['a\u3000b', 'nonAscii', /non-ASCII/i],
      ['prod🚀', 'nonAscii', /non-ASCII/i],
      ['prod web', 'whitespace', /spaces are not allowed/i],
      ['prod\tweb', 'whitespace', /spaces are not allowed/i],
      ['   ', 'whitespace', /spaces are not allowed/i],
      ['prod@1', 'invalidChars', /unsupported characters/i],
      ['prod/web', 'invalidChars', /unsupported characters/i],
      ['prod web@1', 'invalidChars', /unsupported characters/i],
      ['prod\u0000', 'invalidChars', /unsupported characters/i],
      ['-prod', 'invalidStart', /must start with an ASCII letter or digit/i],
      ['_prod', 'invalidStart', /must start with an ASCII letter or digit/i],
      ['.prod', 'invalidStart', /must start with an ASCII letter or digit/i],
      ['a'.repeat(MAX_SSH_ALIAS_CHARS + 1), 'tooLong', /at most 64 characters/i],
    ]

    for (const [alias, expectedError, expectedPattern] of cases) {
      expect(validateSshAlias(alias), `alias: ${JSON.stringify(alias)}`).toBe(expectedError)
      expect(isValidSshAlias(alias)).toBe(false)
      expect(sshAliasErrorMessage(expectedError, alias)).toMatch(expectedPattern)
    }
  })

  it('accepts ASCII and Unicode SSH usernames while rejecting unsafe inputs', () => {
    for (const valid of [
      'root',
      'deploy',
      'ec2-user',
      '_www',
      'john.doe',
      'user_01',
      '张三',
      '测试用户',
      '管理员_01',
      '王.小明',
      '开发-01',
      '田中太郎',
      '홍길동',
      'иван',
      'José',
      'Jose\u0301',
      'राम',
      'สมชาย',
      '张'.repeat(64),
    ]) {
      expect(isValidSshUsername(valid), `expected valid: ${JSON.stringify(valid)}`).toBe(true)
    }

    for (const invalid of [
      '',
      '-',
      '-root',
      '-oProxyCommand=id',
      '-张三',
      ' ',
      'user name',
      '张 三',
      'user\tname',
      'user\nname',
      'user\rname',
      '张\u3000三',
      'user\u00A0name',
      '\u0000',
      'user\u0000',
      'user\u0007',
      'user\u001b',
      'user\u007f',
      'user\u0085',
      'user\u200b',
      'user\u202e',
      'user\ufeff',
      'user\ufe0f',
      'root;id',
      'root|id',
      'root&id',
      '$(whoami)',
      '`id`',
      'a$b',
      "a'b",
      'a"b',
      'DOMAIN\\user',
      'a/b',
      'user@host',
      'user:22',
      'user,other',
      'a=b',
      '\u0301',
      '😀',
      'a'.repeat(65),
      '张'.repeat(65),
    ]) {
      expect(isValidSshUsername(invalid), `expected invalid: ${JSON.stringify(invalid)}`).toBe(
        false,
      )
    }
  })

  it('parses CSV batch rows including Unicode usernames and reports malformed entries', () => {
    const csv = [
      '# comment line',
      'prod-web-01, deploy@10.0.1.11:22, prod-web, production',
      'staging-01, ubuntu@172.16.0.10:2222, staging;qa, standard',
      'ops@10.0.2.5',
      'win-dev-01, 张三@10.0.1.20:22, win, standard',
      '测试用户@10.0.2.6',
      'bad-row, not-an-endpoint',
      'bad-flag, -oProxyCommand=id@10.0.1.21',
      'bad-space, 张 三@10.0.1.22',
      'bad-shell, root;id@10.0.1.23',
      '生产主机, ops@10.0.1.24',
      'prod web, ops@10.0.1.25',
      '-leading-dash, ops@10.0.1.26',
      `${'a'.repeat(MAX_SSH_ALIAS_CHARS + 1)}, ops@10.0.1.27`,
    ].join('\n')

    const parsed = parseSshCsvBatch(csv, new Set(['prod-web-01']))
    expect(parsed.candidates).toHaveLength(5)
    expect(parsed.candidates[0]).toMatchObject({
      alias: 'prod-web-01',
      host: '10.0.1.11',
      port: 22,
      username: 'deploy',
      groups: ['prod-web'],
      tier: 'production',
      alreadyAdded: true,
    })
    expect(parsed.candidates[1]).toMatchObject({
      alias: 'staging-01',
      port: 2222,
      groups: ['staging', 'qa'],
      tier: 'standard',
    })
    expect(parsed.candidates[2]).toMatchObject({
      alias: '10.0.2.5',
      username: 'ops',
      port: 22,
    })
    expect(parsed.candidates[3]).toMatchObject({
      alias: 'win-dev-01',
      host: '10.0.1.20',
      port: 22,
      username: '张三',
      groups: ['win'],
      tier: 'standard',
    })
    expect(parsed.candidates[4]).toMatchObject({
      alias: '10.0.2.6',
      host: '10.0.2.6',
      port: 22,
      username: '测试用户',
    })
    expect(parsed.errors.map((e) => e.line)).toEqual([7, 8, 9, 10, 11, 12, 13, 14])
    expect(parsed.errors.slice(4).map((e) => e.aliasError)).toEqual([
      'nonAscii',
      'whitespace',
      'invalidStart',
      'tooLong',
    ])
    expect(parsed.errors[4]?.reason).toMatch(/non-ASCII/i)
    expect(parsed.errors[5]?.reason).toMatch(/spaces are not allowed/i)
    expect(parsed.errors[6]?.reason).toMatch(/must start with an ASCII letter or digit/i)
    expect(parsed.errors[7]?.reason).toMatch(/at most 64 characters/i)
  })

  it('resolves aliases and group selectors into unique server snapshots', () => {
    const servers = [
      server({ id: '1', alias: 'prod-web-01', groups: ['prod-web'], tier: 'production' }),
      server({ id: '2', alias: 'prod-web-02', groups: ['prod-web'], tier: 'production' }),
      server({ id: '3', alias: 'staging-01', groups: ['staging'] }),
    ]
    const resolved = resolveSshTargets(servers, ['group:prod-web', 'prod-web-01', 'missing-box'])
    expect(resolved.matched.map((s) => s.id)).toEqual(['1', '2'])
    expect(resolved.missing).toEqual(['missing-box'])
    expect(resolved.groupLabels).toEqual(['prod-web'])
  })

  it('normalizes SSH agent socket paths and validates providers', () => {
    expect(isValidSshAgentProvider('1password')).toBe(true)
    expect(isValidSshAgentProvider('system')).toBe(true)
    expect(isValidSshAgentProvider('custom')).toBe(true)
    expect(isValidSshAgentProvider('unknown')).toBe(false)

    // 剥离从 ~/.ssh/config 复制 IdentityAgent 时携带的首尾成对引号。
    expect(
      normalizeSshAgentSocketPath(
        '  "~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"  ',
      ),
    ).toBe('~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock')
    expect(normalizeSshAgentSocketPath("'~/.1password/agent.sock'")).toBe('~/.1password/agent.sock')
    expect(normalizeSshAgentSocketPath('~/.1password/agent.sock')).toBe('~/.1password/agent.sock')
  })

  it('strictly allows only remote loopback hosts for SSH port forwarding', () => {
    expect(normalizeSshForwardRemoteHost(undefined)).toBe('127.0.0.1')
    expect(normalizeSshForwardRemoteHost('')).toBe('127.0.0.1')
    expect(normalizeSshForwardRemoteHost('  ')).toBe('127.0.0.1')
    expect(normalizeSshForwardRemoteHost('127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeSshForwardRemoteHost(' 127.0.0.1 ')).toBe('127.0.0.1')
    expect(normalizeSshForwardRemoteHost('::1')).toBe('::1')
    expect(normalizeSshForwardRemoteHost('[::1]')).toBe('::1')
    expect(normalizeSshForwardRemoteHost('localhost')).toBe('localhost')
    expect(normalizeSshForwardRemoteHost('LOCALHOST')).toBe('localhost')

    // 严防内网穿透：任何非回环 IP、通配地址、云元数据地址与域名一律拒绝。
    for (const bad of [
      '0.0.0.0',
      '::',
      '127.0.0.2',
      '10.0.0.5',
      '172.16.0.1',
      '192.168.1.10',
      '169.254.169.254',
      '[::ffff:10.0.0.1]',
      'internal.service.local',
      'localhost.evil.com',
      '127.0.0.1\n10.0.0.1',
    ]) {
      expect(normalizeSshForwardRemoteHost(bad), `should reject ${bad}`).toBeNull()
    }
  })

  it('validates optional local forward port against privileged and out-of-range values', () => {
    expect(validateSshForwardLocalPort(undefined)).toBeNull()
    expect(validateSshForwardLocalPort(0)).toBeNull()
    expect(validateSshForwardLocalPort(MIN_SSH_LOCAL_FORWARD_PORT)).toBeNull()
    expect(validateSshForwardLocalPort(3000)).toBeNull()
    expect(validateSshForwardLocalPort(65535)).toBeNull()

    expect(validateSshForwardLocalPort(80)).toMatch(/1024/)
    expect(validateSshForwardLocalPort(443)).toMatch(/1024/)
    expect(validateSshForwardLocalPort(1023)).toMatch(/1024/)
    expect(validateSshForwardLocalPort(-1)).toMatch(/1024/)
    expect(validateSshForwardLocalPort(65536)).toMatch(/65535/)
    expect(validateSshForwardLocalPort(3000.5)).toMatch(/integer/i)
  })

  it('validates manual SSH server form drafts with field-level errors before IPC submission', () => {
    const existing = [
      server({ id: 'srv-1', alias: 'prod-web-01' }),
      server({ id: 'srv-2', alias: 'bastion', jumpServerId: 'srv-1' }),
      server({ id: 'srv-deleted', alias: 'old-box', deletedAt: 100 }),
    ]

    expect(
      validateManualSshServerInput(
        { alias: '  edge-01 ', host: ' 10.0.1.9 ', username: ' deploy ', port: '' },
        existing,
      ),
    ).toEqual({
      ok: true,
      alias: 'edge-01',
      host: '10.0.1.9',
      username: 'deploy',
      port: 22,
      jumpServerId: null,
    })

    // Allows reusing an alias owned by a soft-deleted record or the server currently being edited.
    expect(
      validateManualSshServerInput(
        { alias: 'old-box', host: '10.0.1.9', username: 'deploy', port: '2222' },
        existing,
      ),
    ).toMatchObject({ ok: true, alias: 'old-box', port: 2222 })
    expect(
      validateManualSshServerInput(
        { alias: 'prod-web-01', host: '10.0.1.9', username: 'deploy', port: '22' },
        existing,
        { editingServerId: 'srv-1' },
      ),
    ).toMatchObject({ ok: true, alias: 'prod-web-01' })

    // Alias errors (non-ASCII, duplicate case-insensitive).
    expect(
      validateManualSshServerInput(
        { alias: '生产主机', host: '10.0.1.9', username: 'root', port: '22' },
        existing,
      ),
    ).toEqual({ ok: false, error: { field: 'alias', code: 'nonAscii' } })
    expect(
      validateManualSshServerInput(
        { alias: 'PROD-WEB-01', host: '10.0.1.9', username: 'root', port: '22' },
        existing,
      ),
    ).toEqual({ ok: false, error: { field: 'alias', code: 'duplicate' } })

    // Host, username, and strict port validation.
    expect(
      validateManualSshServerInput(
        { alias: 'app-1', host: '-bad.host', username: 'root', port: '22' },
        existing,
      ),
    ).toEqual({ ok: false, error: { field: 'host', code: 'invalidHost' } })
    expect(
      validateManualSshServerInput(
        { alias: 'app-1', host: '10.0.1.9', username: 'user@host', port: '22' },
        existing,
      ),
    ).toEqual({ ok: false, error: { field: 'username', code: 'invalidUsername' } })
    for (const badPort of ['0', '65536', '-22', '22.5', 'abc', '22px']) {
      expect(
        validateManualSshServerInput(
          { alias: 'app-1', host: '10.0.1.9', username: 'root', port: badPort },
          existing,
        ),
        `port: ${badPort}`,
      ).toEqual({ ok: false, error: { field: 'port', code: 'invalidPort' } })
    }

    // Jump host validation (self-reference or cycle when editing).
    expect(
      validateManualSshServerInput(
        {
          alias: 'prod-web-01',
          host: '10.0.1.9',
          username: 'root',
          port: '22',
          jumpServerId: 'srv-2',
        },
        existing,
        { editingServerId: 'srv-1' },
      ),
    ).toMatchObject({ ok: false, error: { field: 'jump', code: 'invalidJump' } })
  })

  it('strips Electron IPC wrapper prefixes and formats plain PortRejection objects without [object Object]', () => {
    expect(
      formatSshDialogError(
        new Error("Error invoking remote method 'ssh-vault:upsert-server': Error: Invalid port"),
      ),
    ).toBe('Invalid port')
    expect(
      formatSshDialogError(
        'Error invoking remote method "ssh-vault:upsert-credential": TypeError: Private key is empty',
      ),
    ).toBe('Private key is empty')
    expect(formatSshDialogError(new Error('Host already exists'))).toBe('Host already exists')
    expect(
      formatSshDialogError({
        name: 'PortRequestError',
        code: 'invalid_params',
        message: 'host is not a valid SSH host',
      }),
    ).toBe('host is not a valid SSH host')
    expect(formatSshDialogError({ code: 'timeout', message: '' })).toBe('timeout')
    expect(formatSshDialogError({ reason: 'Connection dropped' })).toBe('Connection dropped')
    expect(formatSshDialogError({})).not.toContain('[object Object]')
    expect(formatSshDialogError(null)).toBe('')
    expect(formatSshDialogError(undefined)).toBe('')
  })

  it('classifies SSH probe errors across key format, key files, passphrases, auth, host keys, and network failures', () => {
    const cases: Array<
      [string, SshProbeErrorCode, { errnoCode?: string; status?: 'auth_failed' | 'unreachable' }?]
    > = [
      ['Cannot parse privateKey: Unsupported key format', 'unsupported_key_format'],
      ['PuTTY-User-Key-File-3 format is not supported', 'unsupported_key_format'],
      ['privateKey value does not contain a (valid) private key', 'unsupported_key_format'],
      ['Load key "/Users/me/.ssh/id.ppk": invalid format', 'unsupported_key_format'],
      ['Load key "/Users/me/.ssh/bad": error in libcrypto', 'unsupported_key_format'],
      [
        "ENOENT: no such file or directory, open '/Users/me/.ssh/missing_key'",
        'key_file_missing',
        { errnoCode: 'ENOENT' },
      ],
      [
        'no such identity: /Users/me/.ssh/missing_key: No such file or directory',
        'key_file_missing',
      ],
      [
        "EACCES: permission denied, open '/Users/me/.ssh/id_ed25519'",
        'key_file_unreadable',
        { errnoCode: 'EACCES' },
      ],
      [
        'Key file path is a directory: /Users/me/.ssh',
        'key_file_unreadable',
        { errnoCode: 'EISDIR' },
      ],
      [
        'WARNING: UNPROTECTED PRIVATE KEY FILE!\nPermissions 0644 for key are too open.',
        'key_file_unreadable',
      ],
      [
        'Cannot parse privateKey: Encrypted private OpenSSH key detected, but no passphrase given',
        'passphrase_required',
      ],
      [
        'Cannot parse privateKey: Encrypted OpenSSH private key detected, but no passphrase given',
        'passphrase_required',
      ],
      [
        'Cannot parse privateKey: OpenSSH key integrity check failed -- bad passphrase?',
        'passphrase_invalid',
      ],
      [
        'Cannot parse privateKey: Malformed OpenSSH private key. Bad passphrase?',
        'passphrase_invalid',
      ],
      ['Load key "/Users/me/.ssh/id_rsa": incorrect passphrase supplied', 'passphrase_invalid'],
      [
        'error:06065064:digital envelope routines:EVP_DecryptFinal_ex:bad decrypt',
        'passphrase_invalid',
      ],
      ['All configured authentication methods failed', 'auth_failed'],
      ['admin@nas.local: Permission denied (publickey,password).', 'password_required'],
      ['deploy@prod: Permission denied (publickey).', 'publickey_rejected'],
      ['Received disconnect from 10.0.0.1: Too many authentication failures', 'too_many_failures'],
      ['No credential bound to server "prod-01".', 'no_credential'],
      ['SSH_AUTH_SOCK is not set on this host.', 'agent_unavailable'],
      [
        'Pinned public key (SHA256:abc) was not found in the SSH agent (2 key(s) available).',
        'agent_unavailable',
      ],
      [
        'No ED25519 host key is known for 10.0.0.1.\nHost key verification failed.',
        'host_key_untrusted',
      ],
      ['WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!', 'host_key_changed'],
      ['connect ETIMEDOUT 198.51.100.10:22', 'timeout'],
      ['ssh: connect to host 198.51.100.10 port 22: Operation timed out', 'timeout'],
      ['getaddrinfo ENOTFOUND bad.example.invalid', 'dns_failed'],
      [
        'ssh: Could not resolve hostname bad.example.invalid: nodename nor servname provided',
        'dns_failed',
      ],
      ['connect ECONNREFUSED 127.0.0.1:2222', 'connection_refused'],
      ['ssh: connect to host 10.0.0.5 port 22: No route to host', 'no_route'],
      ['connect ENETUNREACH 203.0.113.1:22', 'network_unreachable'],
      ['kex_exchange_identification: Connection closed by remote host', 'connection_closed'],
      ['stdio forwarding failed', 'jump_host_failed'],
      ['Could not resolve "old-box" from ~/.ssh/config.', 'ssh_config_missing'],
      ['OpenSSH client (ssh) is not installed on this host.', 'ssh_client_missing'],
      ['Something completely unexpected happened', 'unknown'],
    ]

    for (const [message, expected, opts] of cases) {
      expect(classifySshProbeError(message, opts), message).toBe(expected)
    }

    expect(isSshCredentialErrorCode('unsupported_key_format')).toBe(true)
    expect(isSshCredentialErrorCode('key_file_missing')).toBe(true)
    expect(isSshCredentialErrorCode('passphrase_required')).toBe(true)
    expect(isSshCredentialErrorCode('timeout')).toBe(false)
    expect(isSshCredentialErrorCode('connection_refused')).toBe(false)
    expect(normalizeSshKeyFilePath('  "~/.ssh/id_ed25519"  ')).toBe('~/.ssh/id_ed25519')
  })

  it('redacts private keys, PuTTY key material, and passwords when sanitizing raw SSH errors', () => {
    const leakedPem = [
      'Cannot parse privateKey:',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=',
      '-----END OPENSSH PRIVATE KEY-----',
      'passphrase=super-secret-value password="my-password"',
    ].join('\n')
    const sanitized = sanitizeSshRawError(leakedPem)
    expect(sanitized).toContain('[REDACTED PRIVATE KEY]')
    expect(sanitized).toContain('passphrase=[REDACTED]')
    expect(sanitized).toContain('password=[REDACTED]')
    expect(sanitized).not.toContain('b3BlbnNzaC1rZXktdjE')
    expect(sanitized).not.toContain('super-secret-value')
    expect(sanitized).not.toContain('my-password')

    const leakedPpk = [
      'PuTTY-User-Key-File-3: ssh-ed25519',
      'Public-Lines: 1',
      'AAAAC3NzaC1lZDI1NTE5',
      'Private-Lines: 1',
      'SECRETBASE64BODY',
      'Private-MAC: deadbeef',
    ].join('\n')
    const sanitizedPpk = sanitizeSshRawError(leakedPpk)
    expect(sanitizedPpk).toContain('[REDACTED KEY MATERIAL]')
    expect(sanitizedPpk).not.toContain('SECRETBASE64BODY')
    expect(sanitizedPpk).not.toContain('deadbeef')

    // Preserves concise diagnostic messages without mangling them.
    expect(sanitizeSshRawError('Cannot parse privateKey: Unsupported key format')).toBe(
      'Cannot parse privateKey: Unsupported key format',
    )
  })

  it('keeps ssh locale keys in sync between en and zh-CN', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out: string[] = []
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          out.push(...collectKeys(v as Record<string, unknown>, key))
        } else {
          out.push(key)
        }
      }
      return out.sort()
    }
    expect(collectKeys(enSsh)).toEqual(collectKeys(zhSsh))
    expect(enSsh.keyFile.browse).toBeTruthy()
    expect(zhSsh.keyFile.browse).toBeTruthy()
    // Chinese has one plural form, so plural suffixes are compared as one key.
    const unplural = (keys: string[]) => [
      ...new Set(keys.map((k) => k.replace(/_(zero|one|two|few|many|other)$/, ''))),
    ]
    expect(unplural(collectKeys(enSettings.sshServers))).toEqual(
      unplural(collectKeys(zhSettings.sshServers)),
    )
  })

  it('builds ssh.revokeLease payloads with { all: true } for revoke-all and { leaseId } for one lease', () => {
    expect(buildSshRevokeLeaseParams()).toEqual({ all: true })
    expect(buildSshRevokeLeaseParams(undefined)).toEqual({ all: true })
    expect(buildSshRevokeLeaseParams(null)).toEqual({ all: true })
    expect(buildSshRevokeLeaseParams({ id: 'lease-42' })).toEqual({ leaseId: 'lease-42' })
  })
})

describe('adding servers by address and sharing logins', () => {
  const tokyo = server({
    id: 's1',
    alias: '198.51.100.24',
    name: '东京 VPS',
    host: '198.51.100.24',
    username: 'root',
    credentialId: 'c1',
  })
  const sg = server({
    id: 's2',
    alias: 'sg',
    host: '203.0.113.42',
    username: 'root',
    port: 2222,
    credentialId: 'c1',
  })

  it('splits pasted addresses into host, user and port while rejecting schemes and malformed hosts', () => {
    expect(parseSshAddressInput('root@198.51.100.24:2222')).toEqual({
      host: '198.51.100.24',
      username: 'root',
      port: 2222,
    })
    expect(parseSshAddressInput('ssh root@10.0.0.1 -p 2200')).toEqual({
      host: '10.0.0.1',
      username: 'root',
      port: 2200,
    })
    expect(parseSshAddressInput('[2001:db8::1]:22')).toEqual({ host: '2001:db8::1', port: 22 })
    expect(parseSshAddressInput('[::1]:22')).toEqual({ host: '::1', port: 22 })
    expect(parseSshAddressInput('::1')).toEqual({ host: '::1' })
    expect(parseSshAddressInput('2001:db8::1')).toEqual({ host: '2001:db8::1' })
    expect(parseSshAddressInput('fe80::1%en0')).toEqual({ host: 'fe80::1%en0' })
    expect(parseSshAddressInput('[fe80::1%en0]:22')).toEqual({ host: 'fe80::1%en0', port: 22 })
    expect(parseSshAddressInput('root@[fe80::1%en0]:2222')).toEqual({
      host: 'fe80::1%en0',
      username: 'root',
      port: 2222,
    })
    expect(parseSshAddressInput('example.com')).toEqual({ host: 'example.com' })
    expect(parseSshAddressInput('exa_mple.invalid')).toEqual({ host: 'exa_mple.invalid' })

    // Schemes and malformed multi-colon non-IPv6 addresses must be rejected.
    expect(parseSshAddressInput('ssh://example.invalid')).toBeNull()
    expect(parseSshAddressInput('  ssh://deploy@example.com ')).toBeNull()
    expect(parseSshAddressInput('https://example.invalid')).toBeNull()
    expect(parseSshAddressInput('ssh ssh://deploy@example.com')).toBeNull()
    expect(parseSshAddressInput('example.invalid:22:33')).toBeNull()
    expect(parseSshAddressInput('host:22:33')).toBeNull()
    expect(parseSshAddressInput('root@host:22:33')).toBeNull()
    expect(parseSshAddressInput('[example.invalid]:22')).toBeNull()

    // Existing command-injection, whitespace, and port guards stay enforced.
    expect(parseSshAddressInput('root@host:99999')).toBeNull()
    expect(parseSshAddressInput('root@host:0')).toBeNull()
    expect(parseSshAddressInput('[::1]:99999')).toBeNull()
    expect(parseSshAddressInput('root@')).toBeNull()
    expect(parseSshAddressInput('-oProxyCommand=x')).toBeNull()
    expect(parseSshAddressInput('a b')).toBeNull()
  })

  it('validates SSH hosts including IPv6 zones and underscore aliases while rejecting schemes and multi-colon non-IPv6', () => {
    for (const valid of [
      'example.invalid',
      'exa_mple.invalid',
      'my_ssh_alias',
      '198.51.100.24',
      '::1',
      '2001:db8::1',
      'fe80::1%en0',
      'fe80::1%eth0.10',
      'fe80::1%12',
    ]) {
      expect(isValidSshHost(valid), valid).toBe(true)
    }
    for (const invalid of [
      '',
      'ssh://example.invalid',
      'https://example.invalid',
      'example.invalid:22:33',
      'host:22:33',
      '1.2.3.4:22',
      ':::',
      'fe80::1%',
      'fe80::1%en0 -oProxyCommand=x',
      'fe80::1%en0/bad',
      '-oProxyCommand=evil',
      'a b',
      '[::1]',
    ]) {
      expect(isValidSshHost(invalid), invalid).toBe(false)
    }
    expect(hasSshAddressScheme('ssh://example.invalid')).toBe(true)
    expect(hasSshAddressScheme('  SSH://user@host:22 ')).toBe(true)
    expect(hasSshAddressScheme('https://example.invalid')).toBe(true)
    expect(hasSshAddressScheme('example.invalid')).toBe(false)
    expect(hasSshAddressScheme('::1')).toBe(false)
    expect(hasSshAddressScheme('[::1]:22')).toBe(false)
    expect(hasSshAddressScheme('fe80::1%en0')).toBe(false)
  })

  it('finds a server already added at the same host, port and user', () => {
    const servers = [tokyo, sg]
    expect(
      findDuplicateSshServer(servers, { host: '198.51.100.24', port: 22, username: 'root' })?.id,
    ).toBe('s1')
    expect(
      findDuplicateSshServer(servers, { host: '198.51.100.24', port: 2222, username: 'root' }),
    ).toBeUndefined()
    expect(
      findDuplicateSshServer(servers, { host: '198.51.100.24', port: 22, username: 'admin' }),
    ).toBeUndefined()
    expect(
      findDuplicateSshServer(servers, { host: '198.51.100.24', port: 22, username: 'root' }, 's1'),
    ).toBeUndefined()
  })

  it('reads the Add several list line by line', () => {
    const lines = parseSshPasteList(
      [
        '香港, root@192.0.2.10',
        'admin@192.0.2.11:2200',
        '',
        '# comment',
        '缺地址,',
        '重复, root@198.51.100.24',
        'again, root@192.0.2.10:22',
        'bad, root@host:0',
      ].join('\n'),
      [tokyo, sg],
    )
    expect(lines).toEqual([
      { line: 1, status: 'ready', name: '香港', host: '192.0.2.10', port: 22, username: 'root' },
      { line: 2, status: 'ready', host: '192.0.2.11', port: 2200, username: 'admin' },
      { line: 5, status: 'missing_address', name: '缺地址' },
      {
        line: 6,
        status: 'duplicate',
        name: '重复',
        host: '198.51.100.24',
        port: 22,
        username: 'root',
        duplicateOf: '东京 VPS',
      },
      {
        line: 7,
        status: 'duplicate',
        name: 'again',
        host: '192.0.2.10',
        port: 22,
        username: 'root',
        duplicateOf: '香港',
      },
      { line: 8, status: 'invalid', name: 'bad' },
    ])
  })

  it('marks names the vault would refuse in the Add several list', () => {
    const statuses = (text: string) =>
      parseSshPasteList(text, [tokyo, sg]).map((l) => [l.line, l.status])
    // An existing server's name or alias, whatever the case.
    expect(statuses('东京 vps, root@10.0.0.2\nSG, root@10.0.0.3\ndb, root@10.0.0.4')).toEqual([
      [1, 'name_taken'],
      [2, 'name_taken'],
      [3, 'ready'],
    ])
    // A name used earlier in the list, or the alias an earlier line will get from its address.
    expect(
      statuses('web, root@10.0.0.2\nWeb, root@10.0.0.3\n10.0.0.2, root@10.0.0.4\nroot@10.0.0.3'),
    ).toEqual([
      [1, 'ready'],
      [2, 'name_taken'],
      [3, 'name_taken'],
      [4, 'ready'],
    ])
    // A removed server's name is free again, and a name may repeat its own address.
    expect(parseSshPasteList('sg, root@10.0.0.2', [{ ...sg, deletedAt: 1 }])[0]?.status).toBe(
      'ready',
    )
    expect(statuses('10.0.0.9, root@10.0.0.9')).toEqual([[1, 'ready']])
  })

  it('keeps only the lines still to fix after a partly saved Add several list', () => {
    const text = [
      '# mine',
      'db, root@10.0.0.3',
      'again, root@198.51.100.24',
      'sg, root@10.0.0.2',
      'web, root@10.0.0.4',
    ].join('\r\n')
    const parsed = parseSshPasteList(text, [tokyo, sg])
    expect(remainingSshPasteList(text, parsed, new Map([[5, 'Disk full.']]))).toEqual({
      text: 'sg, root@10.0.0.2\nweb, root@10.0.0.4',
      errors: ['2: Disk full.'],
    })
    const done = 'db, root@10.0.0.3\nagain, root@198.51.100.24'
    expect(remainingSshPasteList(done, parseSshPasteList(done, [tokyo, sg]), new Map())).toEqual({
      text: '',
      errors: [],
    })
  })

  it('lets agents find a server by name, alias, id or address', () => {
    const servers = [tokyo, sg]
    const pick = (sel: string) => resolveSshTargets(servers, [sel]).matched.map((s) => s.id)
    expect(pick('东京 VPS')).toEqual(['s1'])
    expect(pick('东京 vps')).toEqual(['s1'])
    expect(pick('sg')).toEqual(['s2'])
    expect(pick('s2')).toEqual(['s2'])
    expect(pick('root@203.0.113.42:2222')).toEqual(['s2'])
    expect(pick('203.0.113.42')).toEqual(['s2'])
    expect(resolveSshTargets(servers, ['nowhere']).missing).toEqual(['nowhere'])
    expect(sshServerDisplayName(tokyo)).toBe('东京 VPS')
    expect(sshServerDisplayName(sg)).toBe('sg')
  })

  it('matches no server by a name that is empty once cleaned', () => {
    const servers = [sg, tokyo]
    expect(sg.name ?? '').toBe('')
    for (const sel of ['', '  ', '\u200B', '\u0007', '\u202E\uFEFF', '\u200B \u0007']) {
      expect(findSshServerBySelector(servers, sel)).toBeUndefined()
      expect(resolveSshTargets(servers, [sel]).matched).toEqual([])
    }
    expect(resolveSshTargets(servers, ['\u200B', 'sg'])).toMatchObject({
      matched: [{ id: 's2' }],
      missing: ['\u200B'],
    })
    expect(findSshServerBySelector(servers, '\u200B\u4E1C\u4EAC VPS')?.id).toBe('s1')
    expect(findSshServerNameConflict(servers, '\u200B')).toBeUndefined()
  })

  it('gives names that look the same one form', () => {
    const nfc = 'caf\u00E9'
    const nfd = 'cafe\u0301'
    expect(normalizeSshServerName(nfd)).toBe(nfc)
    for (const hidden of [
      ...['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF', '\u00AD', '\u034F', '\u061C'],
      ...['\u180E', '\u2064', '\u3164', '\u2800', '\uFE0F', '\u{E0101}', '\u{E0041}', '\u0085'],
      '\uD800',
    ]) {
      expect(normalizeSshServerName(`we${hidden}b`), JSON.stringify(hidden)).toBe('web')
      expect(normalizeSshServerName(hidden)).toBe('')
    }
    expect(normalizeSshServerName('cafe\u200D\u0301')).toBe(nfc)
    expect(normalizeSshServerName('\u4E1C\u4EAC\u3000 VPS 1')).toBe('\u4E1C\u4EAC VPS 1')
    // Cleaning twice changes nothing, also where the limit falls on a space.
    const cut = normalizeSshServerName(`${'a'.repeat(39)} b`)
    expect(cut).toBe('a'.repeat(39))
    expect(normalizeSshServerName(cut)).toBe(cut)
  })

  it('takes an emoji made of joined parts apart, and keeps its parts', () => {
    expect(normalizeSshServerName('\u{1F468}\u200D\u{1F469}\u200D\u{1F467} box')).toBe(
      '\u{1F468}\u{1F469}\u{1F467} box',
    )
    expect(normalizeSshServerName('\u2764\uFE0F')).toBe('\u2764')
    expect(normalizeSshServerName('\u{1F680} web')).toBe('\u{1F680} web')
  })

  it('finds a server by either form of its name, and none when two have it', () => {
    const cafe = { ...tokyo, name: 'caf\u00E9' }
    // As an older host sends it.
    const old = { ...tokyo, name: 'cafe\u0301' }
    for (const server of [cafe, old]) {
      for (const sel of ['caf\u00E9', 'cafe\u0301', 'CAFE\u0301', 'ca\u2060fe\u0301']) {
        expect(findSshServerBySelector([sg, server], sel)?.id).toBe('s1')
      }
      expect(findSshServerNameConflict([sg, server], 'Cafe\u0301')?.id).toBe('s1')
      expect(parseSshPasteList('cafe\u0301, root@10.0.0.9', [server])[0]?.status).toBe('name_taken')
      expect(sshServerDisplayName(server)).toBe('caf\u00E9')
    }
    const twin = { ...sg, name: 'cafe\u0301' }
    expect(sshServersCalled([cafe, twin], 'caf\u00E9').map((s) => s.id)).toEqual(['s1', 's2'])
    expect(resolveSshTargets([cafe, twin], ['caf\u00E9'])).toMatchObject({
      matched: [],
      missing: ['caf\u00E9'],
    })
    expect(findSshServerBySelector([cafe, twin], 'sg')?.id).toBe('s2')
    // A name can also equal another server's alias.
    expect(findSshServerBySelector([{ ...tokyo, name: 'S\u2060G' }, sg], 'sg')).toBeUndefined()
  })

  it('normalizes names and reports conflicts with names and aliases', () => {
    expect(normalizeSshServerName(' a\u202Eb\n  c ')).toBe('ab c')
    expect(Array.from(normalizeSshServerName('长'.repeat(60)))).toHaveLength(
      MAX_SSH_SERVER_NAME_CHARS,
    )
    expect(findSshServerNameConflict([tokyo, sg], 'SG')?.id).toBe('s2')
    expect(findSshServerNameConflict([tokyo, sg], '东京 VPS', 's1')).toBeUndefined()
    expect(generateSshServerAlias('198.51.100.24', new Set(['198.51.100.24']))).toBe(
      '198.51.100.24-2',
    )
    expect(generateSshServerAlias('[2001:db8::1]', new Set())).toBe('2001-db8-1')
    expect(generateSshServerAlias('198.51.100.24', new Set(), 2222)).toBe('198.51.100.24-2222')
    expect(generateSshServerAlias('[2001:db8::1]', new Set(), 2200)).toBe('2001-db8-1-2200')
  })

  it('lists which servers use each login, including logins no server uses', () => {
    const creds = [
      { id: 'c1', name: 'shared', authType: 'managed_password' as const, updatedAt: 1 },
      { id: 'c2', name: 'old', authType: 'managed_password' as const, updatedAt: 1 },
    ]
    const usage = sshLoginUsage([tokyo, sg], creds)
    expect(usage.get('c1')?.map((s) => s.id)).toEqual(['s1', 's2'])
    expect(usage.get('c2')).toEqual([])
  })

  it('changes a shared login for every server, or forks one for this server alone', async () => {
    const calls: Array<{ op: string; input?: unknown; id?: string }> = []
    const api = {
      upsertCredential: vi.fn(async (input: { id?: string; name: string }) => {
        calls.push({ op: 'upsert', input })
        return {
          id: input.id ?? 'c-new',
          name: input.name,
          authType: 'managed_password' as const,
          updatedAt: 1,
        }
      }),
      deleteCredential: vi.fn(async (id: string) => {
        calls.push({ op: 'delete', id })
      }),
    }

    expect(await applySshLoginChange(api, { kind: 'keep' })).toEqual({ credentialId: undefined })
    expect(await applySshLoginChange(api, { kind: 'saved', credentialId: 'c1' })).toEqual({
      credentialId: 'c1',
    })
    expect(calls).toEqual([])

    // Changing the shared password updates the one entry both servers point at.
    const shared = await applySshLoginChange(api, {
      kind: 'update',
      credentialId: 'c1',
      name: 'shared',
      input: { authType: 'managed_password', password: 'new' },
    })
    expect(shared).toEqual({ credentialId: 'c1' })
    expect(calls.at(-1)).toEqual({
      op: 'upsert',
      input: { id: 'c1', name: 'shared', authType: 'managed_password', password: 'new' },
    })

    // "Use its own" makes a new entry and leaves the shared one to the others.
    const own = await applySshLoginChange(api, {
      kind: 'own',
      name: '新加坡 的密码',
      input: { authType: 'managed_password', password: 'mine' },
    })
    expect(own).toEqual({ credentialId: 'c-new', created: 'c-new' })
    expect(calls.at(-1)).toEqual({
      op: 'upsert',
      input: { name: '新加坡 的密码', authType: 'managed_password', password: 'mine' },
    })
    expect(api.deleteCredential).not.toHaveBeenCalled()

    // A failed server save removes the login it created.
    await rollbackCreatedSshLogin(api, own.created)
    expect(api.deleteCredential).toHaveBeenCalledWith('c-new')
  })
})
