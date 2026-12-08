import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CONFIG_SYNC_DOMAINS } from '@shared/config-sync'
import type { IdentityCipher } from '../remote-identity'
import {
  buildSyncAad,
  decodeKeyHandoff,
  decodeRecoveryCode,
  decodeSyncEnvelope,
  decryptSyncBytes,
  decryptSyncJson,
  deriveDomainKey,
  encodeKeyHandoff,
  encodeRecoveryCode,
  encryptSyncBytes,
  encryptSyncJson,
  FileSyncKeyStore,
  generateMasterKey,
  masterKeyFingerprint,
  SafeStorageSyncKeyStore,
  SYNC_MASTER_KEY_BYTES,
  SyncCryptoError,
} from './crypto'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-sync-crypto-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('sync crypto kernel', () => {
  it('generates distinct 256-bit master keys and roundtrips recovery codes', () => {
    const keyA = generateMasterKey()
    const keyB = generateMasterKey()
    expect(keyA.byteLength).toBe(SYNC_MASTER_KEY_BYTES)
    expect(Buffer.from(keyA).equals(Buffer.from(keyB))).toBe(false)

    const code = encodeRecoveryCode(keyA)
    expect(code.startsWith('KTSK-')).toBe(true)
    // 字符表排除易混淆字符 I、L、O、U
    expect(/[ILOU]/.test(code.slice(5))).toBe(false)

    expect(Buffer.from(decodeRecoveryCode(code)).equals(Buffer.from(keyA))).toBe(true)
    // 允许大小写与空白/无连字符输入
    const relaxed = `  ${code.toLowerCase().replace(/-/g, ' ')}  `
    expect(Buffer.from(decodeRecoveryCode(relaxed)).equals(Buffer.from(keyA))).toBe(true)
  })

  it('rejects recovery code typos, transpositions, invalid chars, and truncation', () => {
    const key = generateMasterKey()
    const code = encodeRecoveryCode(key)

    // 修改最后一位有效 Base32 字符 -> 触发校验和失败
    const lastChar = code[code.length - 1]!
    const flipped = `${code.slice(0, -1)}${lastChar === '0' ? '1' : '0'}`
    expect(() => decodeRecoveryCode(flipped)).toThrowError(SyncCryptoError)
    try {
      decodeRecoveryCode(flipped)
    } catch (err) {
      expect((err as SyncCryptoError).code).toBe('invalid_checksum')
    }

    // 任意两位不同字符互换 -> 触发校验和失败
    const chars = [...code]
    const firstIdx = 5
    let swapIdx = 6
    while (chars[swapIdx] === chars[firstIdx] || chars[swapIdx] === '-') swapIdx++
    const tmp = chars[firstIdx]!
    chars[firstIdx] = chars[swapIdx]!
    chars[swapIdx] = tmp
    expect(() => decodeRecoveryCode(chars.join(''))).toThrowError(SyncCryptoError)

    // 易混淆字符 O 立即拒绝
    const withForbidden = `${code.slice(0, 6)}O${code.slice(7)}`
    expect(() => decodeRecoveryCode(withForbidden)).toThrowError(SyncCryptoError)

    // 截断或前缀错误立即拒绝
    expect(() => decodeRecoveryCode(code.slice(0, -2))).toThrowError(SyncCryptoError)
    expect(() => decodeRecoveryCode(`XXXX-${code.slice(5)}`)).toThrowError(SyncCryptoError)
  })

  it('derives cryptographically isolated HKDF-SHA256 subkeys per domain', () => {
    const masterKey = generateMasterKey()
    const seen = new Set<string>()
    for (const domain of CONFIG_SYNC_DOMAINS) {
      const sub1 = deriveDomainKey(masterKey, domain)
      const sub2 = deriveDomainKey(masterKey, domain)
      expect(sub1.byteLength).toBe(32)
      expect(Buffer.from(sub1).equals(Buffer.from(sub2))).toBe(true)
      const hex = Buffer.from(sub1).toString('hex')
      expect(seen.has(hex)).toBe(false)
      seen.add(hex)
    }
    expect(seen.size).toBe(CONFIG_SYNC_DOMAINS.length)
  })

  it('encrypts with AES-256-GCM random IV and rejects AAD or envelope tampering', () => {
    const masterKey = generateMasterKey()
    const payload = { theme: 'dark', zoom: 1.1 }

    const blob1 = encryptSyncJson({
      masterKey,
      accountId: 'acc_123',
      domain: 'settings',
      schemaVersion: 1,
      itemId: 'appearance',
      vaultGeneration: 2,
      payload,
    })
    const blob2 = encryptSyncJson({
      masterKey,
      accountId: 'acc_123',
      domain: 'settings',
      schemaVersion: 1,
      itemId: 'appearance',
      vaultGeneration: 2,
      payload,
    })

    expect(blob1.aad).toBe(
      buildSyncAad({
        accountId: 'acc_123',
        domain: 'settings',
        schemaVersion: 1,
        itemId: 'appearance',
      }),
    )
    expect(Buffer.from(blob1.ciphertext).equals(Buffer.from(blob2.ciphertext))).toBe(false)

    const env = decodeSyncEnvelope(blob1.ciphertext)
    expect(env.version).toBe(1)
    expect(env.iv.byteLength).toBe(12)
    expect(env.authTag.byteLength).toBe(16)

    const decrypted = decryptSyncJson<typeof payload>({
      masterKey,
      accountId: 'acc_123',
      domain: 'settings',
      schemaVersion: 1,
      itemId: 'appearance',
      ciphertext: blob1.ciphertext,
    })
    expect(decrypted).toEqual(payload)

    // 原始二进制字节加解密 roundtrip
    const rawBytes = new Uint8Array([0, 1, 2, 255, 128, 42])
    const rawBlob = encryptSyncBytes({
      masterKey,
      accountId: 'acc_123',
      domain: 'skills',
      schemaVersion: 1,
      itemId: 'custom:demo',
      vaultGeneration: 2,
      plaintext: rawBytes,
    })
    const rawOut = decryptSyncBytes({
      masterKey,
      accountId: 'acc_123',
      domain: 'skills',
      schemaVersion: 1,
      itemId: 'custom:demo',
      ciphertext: rawBlob.ciphertext,
    })
    expect(Buffer.from(rawOut).equals(Buffer.from(rawBytes))).toBe(true)

    // 跨账号、跨域、跨协议版本、跨 itemId 篡改 AAD 均必须解密失败
    const tamperCases = [
      { accountId: 'acc_999', domain: 'settings' as const, schemaVersion: 1, itemId: 'appearance' },
      { accountId: 'acc_123', domain: 'themes' as const, schemaVersion: 1, itemId: 'appearance' },
      { accountId: 'acc_123', domain: 'settings' as const, schemaVersion: 2, itemId: 'appearance' },
      { accountId: 'acc_123', domain: 'settings' as const, schemaVersion: 1, itemId: 'general' },
    ]
    for (const bad of tamperCases) {
      expect(() =>
        decryptSyncJson({
          masterKey,
          ...bad,
          ciphertext: blob1.ciphertext,
        }),
      ).toThrowError(SyncCryptoError)
    }

    // 篡改信封魔数、密文字节或认证标签均必须失败
    const badMagic = new Uint8Array(blob1.ciphertext)
    badMagic[0] ^= 0xff
    expect(() =>
      decryptSyncBytes({
        masterKey,
        accountId: 'acc_123',
        domain: 'settings',
        schemaVersion: 1,
        itemId: 'appearance',
        ciphertext: badMagic,
      }),
    ).toThrowError(SyncCryptoError)

    const badTag = new Uint8Array(blob1.ciphertext)
    badTag[badTag.length - 1] ^= 0x01
    expect(() =>
      decryptSyncBytes({
        masterKey,
        accountId: 'acc_123',
        domain: 'settings',
        schemaVersion: 1,
        itemId: 'appearance',
        ciphertext: badTag,
      }),
    ).toThrowError(SyncCryptoError)

    // 禁止在 AAD 中注入换行符
    expect(() =>
      buildSyncAad({
        accountId: 'acc\nfake',
        domain: 'settings',
        schemaVersion: 1,
        itemId: 'appearance',
      }),
    ).toThrowError(SyncCryptoError)
  })

  it('validates paired-device key handoff expiry, target binding, and replay protection', () => {
    const masterKey = generateMasterKey()
    const issuedAt = 1_700_000_000_000
    const raw = encodeKeyHandoff({
      masterKey,
      accountId: 'acc_abc',
      sourceDeviceId: 'dev_old',
      targetDeviceId: 'dev_new',
      ttlMs: 60_000,
      now: issuedAt,
    })

    const seenNonces = new Set<string>()
    const accepted = decodeKeyHandoff(raw, {
      expectedAccountId: 'acc_abc',
      expectedTargetDeviceId: 'dev_new',
      now: issuedAt + 30_000,
      seenNonces,
    })
    expect(Buffer.from(accepted.masterKey).equals(Buffer.from(masterKey))).toBe(true)
    expect(accepted.envelope.keyFingerprint).toBe(masterKeyFingerprint(masterKey))

    // 重放同一个信封必须被拦截
    expect(() =>
      decodeKeyHandoff(raw, {
        expectedAccountId: 'acc_abc',
        expectedTargetDeviceId: 'dev_new',
        now: issuedAt + 31_000,
        seenNonces,
      }),
    ).toThrowError(SyncCryptoError)

    // 过期信封必须被拦截
    try {
      decodeKeyHandoff(raw, {
        expectedAccountId: 'acc_abc',
        expectedTargetDeviceId: 'dev_new',
        now: issuedAt + 60_001,
      })
      expect.unreachable('should have thrown handoff_expired')
    } catch (err) {
      expect((err as SyncCryptoError).code).toBe('handoff_expired')
    }

    // 错误账号或错误目标设备必须拒绝
    expect(() =>
      decodeKeyHandoff(raw, {
        expectedAccountId: 'acc_other',
        expectedTargetDeviceId: 'dev_new',
        now: issuedAt + 1_000,
      }),
    ).toThrowError(SyncCryptoError)
    expect(() =>
      decodeKeyHandoff(raw, {
        expectedAccountId: 'acc_abc',
        expectedTargetDeviceId: 'dev_wrong',
        now: issuedAt + 1_000,
      }),
    ).toThrowError(SyncCryptoError)
  })

  it('persists master keys through SafeStorageSyncKeyStore and 0600 FileSyncKeyStore', async () => {
    const dir = await makeTempDir()
    const masterKey = generateMasterKey()

    let encryptCalls = 0
    let triggerReEncrypt = false
    const fakeCipher: IdentityCipher = {
      available: async () => true,
      encrypt: async (text) => {
        encryptCalls++
        return Buffer.from(`enc:${text}`, 'utf8')
      },
      decrypt: async (buf) => {
        const raw = buf.toString('utf8')
        if (!raw.startsWith('enc:')) throw new Error('bad cipher')
        return { result: raw.slice(4), shouldReEncrypt: triggerReEncrypt }
      },
      plainText: () => false,
    }

    const desktopStore = new SafeStorageSyncKeyStore(join(dir, 'desktop'), fakeCipher)
    expect(await desktopStore.hasKey('acc_1')).toBe(false)
    const saved = await desktopStore.saveKey('acc_1', masterKey)
    expect(saved.plainText).toBe(false)
    expect(encryptCalls).toBe(1)

    triggerReEncrypt = true
    const loaded = await desktopStore.loadKey('acc_1')
    expect(loaded).not.toBeNull()
    expect(Buffer.from(loaded!.masterKey).equals(Buffer.from(masterKey))).toBe(true)
    expect(encryptCalls).toBe(2)

    await desktopStore.deleteKey('acc_1')
    expect(await desktopStore.hasKey('acc_1')).toBe(false)

    // Daemon 0600 文件适配器
    const daemonDir = join(dir, 'daemon')
    const daemonStore = new FileSyncKeyStore(daemonDir)
    const daemonSaved = await daemonStore.saveKey('acc_daemon', masterKey)
    expect(daemonSaved.plainText).toBe(true)
    const daemonLoaded = await daemonStore.loadKey('acc_daemon')
    expect(daemonLoaded).not.toBeNull()
    expect(Buffer.from(daemonLoaded!.masterKey).equals(Buffer.from(masterKey))).toBe(true)

    // 验证 Unix 文件权限严格为 0600
    if (process.platform !== 'win32') {
      const { readdir } = await import('node:fs/promises')
      const files = await readdir(daemonDir)
      expect(files.length).toBe(1)
      const st = await stat(join(daemonDir, files[0]!))
      expect(st.mode & 0o777).toBe(0o600)
    }
  })
})
