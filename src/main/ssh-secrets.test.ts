import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SshSecretsPush } from '@shared/ssh-vault'
import type { Logger } from './log'
import type { IdentityCipher } from './remote-identity'
import { SshSecretsError, SshSecretsStore, sshSecretsFile } from './ssh-secrets'
import { SshVault, sshVaultFile } from './ssh-vault'

function createRecordingLogger(): { logger: Logger; warnings: string[]; errors: string[] } {
  const warnings: string[] = []
  const errors: string[] = []
  return {
    warnings,
    errors,
    logger: {
      debug: () => {},
      info: () => {},
      warn: (message) => warnings.push(message),
      error: (message) => errors.push(message),
    },
  }
}

function createCipher(overrides: Partial<IdentityCipher> = {}): IdentityCipher {
  return {
    available: async () => true,
    encrypt: async (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
    decrypt: async (buf) => {
      const text = buf.toString('utf8')
      if (!text.startsWith('ENC:')) throw new Error('DPAPI decrypt failed')
      return { result: text.slice(4), shouldReEncrypt: false }
    },
    plainText: () => false,
    ...overrides,
  }
}

describe('SshSecretsStore read-only degradation', () => {
  let dir = ''

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-ssh-secrets-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('degrades to read-only without throwing or touching disk when keychain decryption fails, then recovers once keychain returns', async () => {
    const file = sshSecretsFile(dir)
    const workingCipher = createCipher()
    const { logger: initLog } = createRecordingLogger()

    const initial = await SshSecretsStore.load({
      file,
      cipher: workingCipher,
      changed: () => {},
      log: initLog,
    })
    await initial.set('cred-prod', { password: 'prod-secret-password' })
    const savedOnDisk = await readFile(file, 'utf8')
    expect(savedOnDisk).not.toContain('prod-secret-password')

    const { logger, errors } = createRecordingLogger()
    const pushed: SshSecretsPush[] = []
    const failingCipher = createCipher({
      decrypt: async () => {
        throw new Error('OS keychain locked or user denied access')
      },
    })

    const degraded = await SshSecretsStore.load({
      file,
      cipher: failingCipher,
      changed: (push) => pushed.push(push),
      log: logger,
    })

    expect(degraded.isReadOnly()).toBe(true)
    expect(degraded.readOnlyReason()).toBe('undecryptable')
    expect(degraded.isPlainText()).toBe(false)
    expect(degraded.has('cred-prod')).toBe(false)
    expect(degraded.get('cred-prod')).toBeUndefined()
    expect(degraded.pushPayload()).toEqual({ byId: {}, plainText: false })
    expect(errors.some((line) => line.includes('Could not decrypt ssh-secrets.json'))).toBe(true)

    // Disk file stays intact with zero quarantine files created.
    expect(await readFile(file, 'utf8')).toBe(savedOnDisk)
    expect((await readdir(dir)).some((name) => name.includes('.corrupt-'))).toBe(false)

    // All write operations refuse cleanly without overwriting disk or notifying host.
    await expect(degraded.set('cred-new', { password: 'new-pw' })).rejects.toMatchObject({
      name: 'SshSecretsError',
      code: 'unavailable',
    })
    await expect(degraded.set('cred-prod', {})).rejects.toBeInstanceOf(SshSecretsError)
    await expect(degraded.delete('cred-prod')).rejects.toMatchObject({
      name: 'SshSecretsError',
      code: 'unavailable',
    })
    await expect(degraded.prune(new Set())).rejects.toMatchObject({
      name: 'SshSecretsError',
      code: 'unavailable',
    })
    expect(pushed).toEqual([])
    expect(await readFile(file, 'utf8')).toBe(savedOnDisk)

    // Reloading once the keychain is unlocked recovers the original secrets completely.
    const recovered = await SshSecretsStore.load({
      file,
      cipher: workingCipher,
      changed: () => {},
      log: initLog,
    })
    expect(recovered.isReadOnly()).toBe(false)
    expect(recovered.readOnlyReason()).toBeNull()
    expect(recovered.get('cred-prod')).toEqual({ password: 'prod-secret-password' })
  })

  it('degrades to read-only when an encrypted file cannot be decrypted by a missing, unavailable, or erroring cipher', async () => {
    const file = sshSecretsFile(dir)
    const { logger: initLog } = createRecordingLogger()
    const initial = await SshSecretsStore.load({
      file,
      cipher: createCipher(),
      changed: () => {},
      log: initLog,
    })
    await initial.set('cred-1', { password: 'keep-me-encrypted' })
    const savedOnDisk = await readFile(file, 'utf8')

    const ciphers: Array<IdentityCipher | null> = [
      null,
      createCipher({ available: async () => false }),
      createCipher({
        available: async () => {
          throw new Error('secret service unavailable')
        },
      }),
      createCipher({
        decrypt: async () => ({ result: '<<<garbled-not-json>>>', shouldReEncrypt: false }),
      }),
      createCipher({
        decrypt: async () => ({ result: '[]', shouldReEncrypt: false }),
      }),
    ]

    for (const candidate of ciphers) {
      const { logger } = createRecordingLogger()
      const store = await SshSecretsStore.load({
        file,
        cipher: candidate,
        changed: () => {},
        log: logger,
      })
      expect(store.isReadOnly()).toBe(true)
      expect(store.readOnlyReason()).toBe('undecryptable')
      expect(store.pushPayload()).toEqual({ byId: {}, plainText: false })
      await expect(store.set('cred-2', { password: 'blocked' })).rejects.toMatchObject({
        code: 'unavailable',
      })
      await expect(store.delete('cred-1')).rejects.toMatchObject({ code: 'unavailable' })
      expect(await readFile(file, 'utf8')).toBe(savedOnDisk)
      expect((await readdir(dir)).some((name) => name.includes('.corrupt-'))).toBe(false)
    }
  })

  it('degrades to read-only and preserves disk contents for newer-version files without quarantining', async () => {
    const file = sshSecretsFile(dir)
    const newerJson = `${JSON.stringify(
      {
        version: 2,
        encrypted: true,
        plainText: false,
        payload: Buffer.from('future-format').toString('base64'),
      },
      null,
      2,
    )}\n`
    await writeFile(file, newerJson, 'utf8')

    const { logger, warnings } = createRecordingLogger()
    const pushed: SshSecretsPush[] = []
    const store = await SshSecretsStore.load({
      file,
      cipher: createCipher(),
      changed: (push) => pushed.push(push),
      log: logger,
    })

    expect(store.isReadOnly()).toBe(true)
    expect(store.readOnlyReason()).toBe('newer')
    expect(store.isPlainText()).toBe(false)
    expect(store.pushPayload()).toEqual({ byId: {}, plainText: false })
    expect(warnings.some((line) => line.includes('newer version of Kettu'))).toBe(true)

    await expect(store.set('cred-1', { password: 'nope' })).rejects.toThrow(
      /newer version of Kettu/,
    )
    await expect(store.delete('cred-1')).rejects.toMatchObject({ code: 'unavailable' })
    await expect(store.prune(new Set(['cred-1']))).rejects.toMatchObject({ code: 'unavailable' })

    expect(pushed).toEqual([])
    expect(await readFile(file, 'utf8')).toBe(newerJson)
    expect((await readdir(dir)).some((name) => name.includes('.corrupt-'))).toBe(false)
  })

  it('quarantines malformed JSON without leaking file text, and degrades to unreadable when OS read fails', async () => {
    const file = sshSecretsFile(dir)
    await writeFile(file, '{ "secret": "TOP_SECRET_MARKER", broken', 'utf8')

    const { logger: jsonLog, warnings: jsonWarnings } = createRecordingLogger()
    const quarantined = await SshSecretsStore.load({
      file,
      cipher: createCipher(),
      changed: () => {},
      log: jsonLog,
    })
    expect(quarantined.isReadOnly()).toBe(false)
    expect(jsonWarnings.join('\n')).not.toContain('TOP_SECRET_MARKER')
    expect((await readdir(dir)).some((name) => name.startsWith('ssh-secrets.corrupt-'))).toBe(true)

    // Simulate OS-level read error (EISDIR) by placing a directory at the file path.
    const dirFile = join(dir, 'nested', 'ssh-secrets.json')
    await mkdir(dirFile, { recursive: true })
    const { logger: ioLog, warnings: ioWarnings } = createRecordingLogger()
    const unreadable = await SshSecretsStore.load({
      file: dirFile,
      cipher: createCipher(),
      changed: () => {},
      log: ioLog,
    })
    expect(unreadable.isReadOnly()).toBe(true)
    expect(unreadable.readOnlyReason()).toBe('unreadable')
    expect(ioWarnings.some((line) => line.includes('Could not read'))).toBe(true)
    await expect(unreadable.set('cred-1', { password: 'nope' })).rejects.toMatchObject({
      code: 'unavailable',
    })
  })

  it('does not crash load when shouldReEncrypt persistence fails after decryption succeeds', async () => {
    const file = sshSecretsFile(dir)
    const { logger: initLog } = createRecordingLogger()
    const initial = await SshSecretsStore.load({
      file,
      cipher: createCipher(),
      changed: () => {},
      log: initLog,
    })
    await initial.set('cred-1', { password: 'still-readable' })

    const { logger, warnings } = createRecordingLogger()
    const store = await SshSecretsStore.load({
      file,
      cipher: createCipher({
        decrypt: async (buf) => {
          const text = buf.toString('utf8')
          return { result: text.slice(4), shouldReEncrypt: true }
        },
        encrypt: async () => {
          throw new Error('keychain write blocked')
        },
      }),
      changed: () => {},
      log: logger,
    })

    expect(store.isReadOnly()).toBe(false)
    expect(store.get('cred-1')).toEqual({ password: 'still-readable' })
    expect(warnings.some((line) => line.includes('Could not re-encrypt ssh-secrets.json'))).toBe(
      true,
    )
  })

  it('keeps SshVault metadata consistent when SshSecretsStore is read-only while allowing secretless ssh_agent credentials', async () => {
    const secretsFile = sshSecretsFile(dir)
    const vaultFile = sshVaultFile(dir)
    const { logger } = createRecordingLogger()
    const workingCipher = createCipher()

    const writableSecrets = await SshSecretsStore.load({
      file: secretsFile,
      cipher: workingCipher,
      changed: () => {},
      log: logger,
    })
    const initialVault = await SshVault.load({
      file: vaultFile,
      secrets: writableSecrets,
      changed: () => {},
      log: logger,
    })
    const managed = await initialVault.upsertCredential({
      name: 'prod-pass',
      authType: 'managed_password',
      password: 'vault-password',
    })
    const savedSecrets = await readFile(secretsFile, 'utf8')
    const savedVault = await readFile(vaultFile, 'utf8')

    // Reload both stores with a failing decryption cipher.
    const readOnlySecrets = await SshSecretsStore.load({
      file: secretsFile,
      cipher: createCipher({
        decrypt: async () => {
          throw new Error('keychain denied')
        },
      }),
      changed: () => {},
      log: logger,
    })
    const vault = await SshVault.load({
      file: vaultFile,
      secrets: readOnlySecrets,
      changed: () => {},
      log: logger,
    })

    // Writing, renaming, converting, or deleting a secret-backed credential fails cleanly before mutating disk.
    await expect(
      vault.upsertCredential({
        name: 'new-pass',
        authType: 'managed_password',
        password: 'blocked',
      }),
    ).rejects.toBeInstanceOf(SshSecretsError)
    await expect(
      vault.upsertCredential({
        id: managed.id,
        name: 'prod-pass-renamed',
        authType: 'managed_password',
      }),
    ).rejects.toBeInstanceOf(SshSecretsError)
    await expect(
      vault.upsertCredential({
        id: managed.id,
        name: 'prod-agent',
        authType: 'ssh_agent',
        agentProvider: 'system',
      }),
    ).rejects.toBeInstanceOf(SshSecretsError)
    await expect(vault.deleteCredential(managed.id)).rejects.toBeInstanceOf(SshSecretsError)

    expect(await readFile(secretsFile, 'utf8')).toBe(savedSecrets)
    expect(await readFile(vaultFile, 'utf8')).toBe(savedVault)
    expect(vault.snapshot().credentials.map((c) => c.id)).toEqual([managed.id])

    // Secretless ssh_agent credentials can still be created and deleted without touching ssh-secrets.json.
    const agentCred = await vault.upsertCredential({
      name: 'local-agent',
      authType: 'ssh_agent',
      agentProvider: 'system',
    })
    expect(vault.snapshot().credentials.some((c) => c.id === agentCred.id)).toBe(true)
    await vault.deleteCredential(agentCred.id)
    expect(vault.snapshot().credentials.some((c) => c.id === agentCred.id)).toBe(false)
    expect(await readFile(secretsFile, 'utf8')).toBe(savedSecrets)

    // Synced credential metadata deletion does not throw when ssh-secrets.json is read-only.
    await vault.deleteSyncedCredentials([managed.id])
    expect(vault.snapshot().credentials).toHaveLength(0)
    expect(await readFile(secretsFile, 'utf8')).toBe(savedSecrets)
  })
})
