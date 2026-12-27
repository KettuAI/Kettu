import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { utils as sshUtils } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildEffectiveKnownHostsFiles,
  evaluateKnownHostsTrust,
  fallbackKnownHostsHostPattern,
  formatKnownHostsHostPattern,
  formatUserKnownHostsOption,
  matchKnownHostsPattern,
  parseKnownHostsText,
  sshKnownHostsFile,
  upsertKettuKnownHost,
} from './ssh-known-hosts'
import { formatHostKeyFingerprint } from './ssh-secrets'

function makeTestPublicKey(): { algorithm: string; base64: string; fingerprint: string } {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const parsed = sshUtils.parseKey(privateKey)
  if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('key parse failed')
  const blob = parsed.getPublicSSH()
  return {
    algorithm: parsed.type,
    base64: blob.toString('base64'),
    fingerprint: formatHostKeyFingerprint(blob),
  }
}

function hashHost(hostToken: string): string {
  const salt = randomBytes(20)
  const digest = createHmac('sha1', salt).update(hostToken.toLowerCase(), 'utf8').digest()
  return `|1|${salt.toString('base64')}|${digest.toString('base64')}`
}

describe('ssh-known-hosts', () => {
  let dir = ''

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-kh-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('formats host patterns for default port, custom port, IPv6, and HostKeyAlias', () => {
    expect(formatKnownHostsHostPattern('Example.COM', 22)).toBe('example.com')
    expect(formatKnownHostsHostPattern('192.168.2.1', 2222)).toBe('[192.168.2.1]:2222')
    expect(formatKnownHostsHostPattern('[::1]', 2222)).toBe('[::1]:2222')
    expect(formatKnownHostsHostPattern('10.0.1.11', 2222, 'Prod-Web')).toBe('prod-web')
  })

  it('matches plain, wildcard, negated, and |1| HMAC-SHA1 hashed known_hosts patterns', () => {
    expect(matchKnownHostsPattern('web-01,10.0.1.11', '10.0.1.11')).toBe(true)
    expect(matchKnownHostsPattern('[10.0.1.11]:2222', '[10.0.1.11]:2222')).toBe(true)
    expect(matchKnownHostsPattern('*.corp.example,!bad.corp.example', 'api.corp.example')).toBe(
      true,
    )
    expect(matchKnownHostsPattern('*.corp.example,!bad.corp.example', 'bad.corp.example')).toBe(
      false,
    )
    const hashed = hashHost('[10.0.1.11]:2222')
    expect(matchKnownHostsPattern(hashed, '[10.0.1.11]:2222')).toBe(true)
    expect(matchKnownHostsPattern(hashed, '10.0.1.11')).toBe(false)
  })

  it('evaluates trust across user known_hosts (plain + hashed), Kettu known_hosts, changed, and revoked keys', async () => {
    const key1 = makeTestPublicKey()
    const key2 = makeTestPublicKey()
    const userKh = path.join(dir, 'user_known_hosts')
    const kettuKh = sshKnownHostsFile(dir)

    const hashedHost = hashHost('hashed.local')
    await writeFile(
      userKh,
      [
        '# user known hosts',
        `192.168.2.1 ${key1.algorithm} ${key1.base64}`,
        `${hashedHost} ${key1.algorithm} ${key1.base64}`,
        `@revoked revoked.local ${key1.algorithm} ${key1.base64}`,
      ].join('\n') + '\n',
    )

    // Trusted in user known_hosts (plain and hashed).
    const plainHit = await evaluateKnownHostsTrust({
      hostPattern: '192.168.2.1',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key1.algorithm, fingerprint: key1.fingerprint },
    })
    expect(plainHit).toMatchObject({
      status: 'trusted',
      trustSource: 'user_known_hosts',
      trustedFile: userKh,
      fingerprint: key1.fingerprint,
    })

    const hashedHit = await evaluateKnownHostsTrust({
      hostPattern: 'hashed.local',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key1.algorithm, fingerprint: key1.fingerprint },
    })
    expect(hashedHit).toMatchObject({ status: 'trusted', trustSource: 'user_known_hosts' })

    // Unknown host.
    const unknown = await evaluateKnownHostsTrust({
      hostPattern: 'brand-new.local',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key1.algorithm, fingerprint: key1.fingerprint },
    })
    expect(unknown).toEqual({ status: 'unknown' })

    // Revoked key.
    const revoked = await evaluateKnownHostsTrust({
      hostPattern: 'revoked.local',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key1.algorithm, fingerprint: key1.fingerprint },
    })
    expect(revoked).toMatchObject({ status: 'revoked', expectedFile: userKh })

    // Changed key detected against user known_hosts.
    const changed = await evaluateKnownHostsTrust({
      hostPattern: '192.168.2.1',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key2.algorithm, fingerprint: key2.fingerprint },
    })
    expect(changed).toEqual({
      status: 'changed',
      expectedAlgorithm: key1.algorithm,
      expectedFingerprint: key1.fingerprint,
      expectedFile: userKh,
      expectedInUserFile: true,
    })
  })

  it('writes and replaces entries in Kettu known_hosts with 0600 permissions without touching user known_hosts', async () => {
    const key1 = makeTestPublicKey()
    const key2 = makeTestPublicKey()
    const userKh = path.join(dir, 'user_known_hosts')
    const kettuKh = sshKnownHostsFile(dir)
    const userBefore = `bastion.local ${key1.algorithm} ${key1.base64}\n`
    await writeFile(userKh, userBefore)

    await upsertKettuKnownHost(kettuKh, {
      hostPattern: '10.0.1.11',
      algorithm: key1.algorithm,
      publicKeyBase64: key1.base64,
    })
    if (process.platform !== 'win32') {
      expect((await stat(kettuKh)).mode & 0o777).toBe(0o600)
    }

    const trusted = await evaluateKnownHostsTrust({
      hostPattern: '10.0.1.11',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key1.algorithm, fingerprint: key1.fingerprint },
    })
    expect(trusted).toMatchObject({ status: 'trusted', trustSource: 'kettu_known_hosts' })

    // Replace existing Kettu entry with key2.
    await upsertKettuKnownHost(kettuKh, {
      hostPattern: '10.0.1.11',
      algorithm: key2.algorithm,
      publicKeyBase64: key2.base64,
      replace: true,
    })
    const entries = parseKnownHostsText(await readFile(kettuKh, 'utf8'), kettuKh)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.fingerprint).toBe(key2.fingerprint)

    // User known_hosts must remain completely untouched.
    expect(await readFile(userKh, 'utf8')).toBe(userBefore)

    // Rejects unsafe patterns or malformed keys.
    await expect(
      upsertKettuKnownHost(kettuKh, {
        hostPattern: 'bad host\nline',
        algorithm: key1.algorithm,
        publicKeyBase64: key1.base64,
      }),
    ).rejects.toThrow(/Invalid SSH host pattern/i)
  })

  it('quotes spaces in UserKnownHostsFile option and filters only overridden user conflicts', async () => {
    expect(
      formatUserKnownHostsOption([
        '/Users/alex/.ssh/known_hosts',
        '/Users/alex/Library/Application Support/Kettu/ssh-known-hosts',
      ]),
    ).toBe(
      '/Users/alex/.ssh/known_hosts "/Users/alex/Library/Application Support/Kettu/ssh-known-hosts"',
    )

    const keyOld = makeTestPublicKey()
    const keyNew = makeTestPublicKey()
    const keyBastion = makeTestPublicKey()
    const userKh = path.join(dir, 'known_hosts')
    const kettuKh = sshKnownHostsFile(dir)
    const runtimeDir = path.join(dir, 'rt')
    await mkdir(runtimeDir, { recursive: true })

    const originalUserContent =
      [
        `bastion ${keyBastion.algorithm} ${keyBastion.base64}`,
        `runner-01 ${keyOld.algorithm} ${keyOld.base64}`,
      ].join('\n') + '\n'
    await writeFile(userKh, originalUserContent)

    // No conflict yet -> returns original files directly.
    const normal = await buildEffectiveKnownHostsFiles({
      hostPattern: 'runner-01',
      userFiles: [userKh],
      kettuFile: kettuKh,
      runtimeDir,
    })
    expect(normal.overriddenUserConflict).toBe(false)
    expect(normal.userKnownHostsFiles).toEqual([userKh, kettuKh])

    // User trusts new key in Kettu's file -> filtered view drops only runner-01 from user copy
    // while preserving bastion and leaving the user's real known_hosts untouched.
    await upsertKettuKnownHost(kettuKh, {
      hostPattern: 'runner-01',
      algorithm: keyNew.algorithm,
      publicKeyBase64: keyNew.base64,
      replace: true,
    })
    const effective = await buildEffectiveKnownHostsFiles({
      hostPattern: 'runner-01',
      userFiles: [userKh],
      kettuFile: kettuKh,
      runtimeDir,
    })
    try {
      expect(effective.overriddenUserConflict).toBe(true)
      const filteredText = await readFile(effective.userKnownHostsFiles[0]!, 'utf8')
      expect(filteredText).toContain('bastion ')
      expect(filteredText).not.toContain('runner-01 ')
      expect(await readFile(userKh, 'utf8')).toBe(originalUserContent)
    } finally {
      await effective.cleanup?.()
    }
  })

  it('matches OpenSSH non-22-port fallback to bare hostname (plain, hashed, IPv6) unless bracketed entry or HostKeyAlias overrides (#12919)', async () => {
    expect(fallbackKnownHostsHostPattern('Example.COM', 22)).toBeUndefined()
    expect(fallbackKnownHostsHostPattern('Example.COM', 2222)).toBe('example.com')
    expect(fallbackKnownHostsHostPattern('[::1]', 2222)).toBe('::1')
    expect(fallbackKnownHostsHostPattern('10.0.1.11', 2222, 'Prod-Web')).toBeUndefined()

    const key1 = makeTestPublicKey()
    const key2 = makeTestPublicKey()
    const userKh = path.join(dir, 'non22_user_kh')
    const kettuKh = sshKnownHostsFile(dir)

    const hashedBare = hashHost('hashed-non22.local')
    await writeFile(
      userKh,
      [
        `10.0.1.11 ${key1.algorithm} ${key1.base64}`,
        `${hashedBare} ${key1.algorithm} ${key1.base64}`,
        `::1 ${key1.algorithm} ${key1.base64}`,
        `[10.0.1.20]:2222 ${key2.algorithm} ${key2.base64}`,
        `10.0.1.20 ${key1.algorithm} ${key1.base64}`,
        `@revoked revoked-bare.local ${key1.algorithm} ${key1.base64}`,
        `@revoked [10.0.1.30]:2222 ${key1.algorithm} ${key1.base64}`,
        `10.0.1.30 ${key1.algorithm} ${key1.base64}`,
      ].join('\n') + '\n',
    )

    // 1. Plain bare hostname fallback (without and with receivedKey).
    const bareNoKey = await evaluateKnownHostsTrust({
      hostPattern: formatKnownHostsHostPattern('10.0.1.11', 2222),
      fallbackHostPattern: fallbackKnownHostsHostPattern('10.0.1.11', 2222),
      userFiles: [userKh],
      kettuFile: kettuKh,
    })
    expect(bareNoKey).toMatchObject({
      status: 'trusted',
      trustSource: 'user_known_hosts',
      trustedFile: userKh,
      fingerprint: key1.fingerprint,
    })

    const bareMatch = await evaluateKnownHostsTrust({
      hostPattern: '[10.0.1.11]:2222',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key1.algorithm, fingerprint: key1.fingerprint },
    })
    expect(bareMatch).toMatchObject({
      status: 'trusted',
      trustSource: 'user_known_hosts',
      fingerprint: key1.fingerprint,
    })

    // Mismatching bare hostname stays unknown (OpenSSH ROQUIET), not changed.
    const bareMismatch = await evaluateKnownHostsTrust({
      hostPattern: '[10.0.1.11]:2222',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key2.algorithm, fingerprint: key2.fingerprint },
    })
    expect(bareMismatch).toEqual({ status: 'unknown' })

    // 2. Hashed |1| bare hostname fallback and IPv6 bare fallback.
    const hashedFallback = await evaluateKnownHostsTrust({
      hostPattern: '[hashed-non22.local]:2222',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key1.algorithm, fingerprint: key1.fingerprint },
    })
    expect(hashedFallback).toMatchObject({
      status: 'trusted',
      trustSource: 'user_known_hosts',
      fingerprint: key1.fingerprint,
    })

    const ipv6Fallback = await evaluateKnownHostsTrust({
      hostPattern: formatKnownHostsHostPattern('::1', 2222),
      userFiles: [userKh],
      kettuFile: kettuKh,
    })
    expect(ipv6Fallback).toMatchObject({
      status: 'trusted',
      trustSource: 'user_known_hosts',
      fingerprint: key1.fingerprint,
    })

    // 3. Explicit [host]:port takes precedence and never falls back on mismatch.
    const bracketedHit = await evaluateKnownHostsTrust({
      hostPattern: '[10.0.1.20]:2222',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key2.algorithm, fingerprint: key2.fingerprint },
    })
    expect(bracketedHit).toMatchObject({ status: 'trusted', fingerprint: key2.fingerprint })

    const bracketedChanged = await evaluateKnownHostsTrust({
      hostPattern: '[10.0.1.20]:2222',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key1.algorithm, fingerprint: key1.fingerprint },
    })
    expect(bracketedChanged).toMatchObject({
      status: 'changed',
      expectedFingerprint: key2.fingerprint,
    })

    // 4. HostKeyAlias set disables bare-hostname fallback (even if alias looks bracketed).
    const aliasNamed = await evaluateKnownHostsTrust({
      hostPattern: formatKnownHostsHostPattern('10.0.1.11', 2222, 'prod-alias'),
      fallbackHostPattern: fallbackKnownHostsHostPattern('10.0.1.11', 2222, 'prod-alias') ?? null,
      userFiles: [userKh],
      kettuFile: kettuKh,
    })
    expect(aliasNamed).toEqual({ status: 'unknown' })

    const aliasBracketed = await evaluateKnownHostsTrust({
      hostPattern: formatKnownHostsHostPattern('10.0.1.11', 2222, '[10.0.1.11]:2222'),
      fallbackHostPattern:
        fallbackKnownHostsHostPattern('10.0.1.11', 2222, '[10.0.1.11]:2222') ?? null,
      userFiles: [userKh],
      kettuFile: kettuKh,
    })
    expect(aliasBracketed).toEqual({ status: 'unknown' })

    // 5. Revoked entries on either bare host or [host]:port are never trusted.
    const bareRevoked = await evaluateKnownHostsTrust({
      hostPattern: '[revoked-bare.local]:2222',
      userFiles: [userKh],
      kettuFile: kettuKh,
      receivedKey: { algorithm: key1.algorithm, fingerprint: key1.fingerprint },
    })
    expect(bareRevoked).toMatchObject({ status: 'revoked', expectedFile: userKh })

    const portRevokedNoKey = await evaluateKnownHostsTrust({
      hostPattern: '[10.0.1.30]:2222',
      userFiles: [userKh],
      kettuFile: kettuKh,
    })
    expect(portRevokedNoKey).toEqual({ status: 'unknown' })
  })
})
