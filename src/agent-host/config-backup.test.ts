import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  backupKey,
  providerTerminalBackupsFile,
  seal,
  SealedBlobStore,
  SealedConfigBackups,
  type SealedConfigBackupLedger,
  unseal,
} from './config-backup'
import { JsonFile, writeFileAtomic } from './storage'

const temps: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-config-backup-test-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('shared sealed config backups', () => {
  it('seals secrets with AES-256-GCM and rejects wrong keys or tampered ciphertext', () => {
    const key = Buffer.alloc(32, 0x42)
    const secret = 'ANTHROPIC_AUTH_TOKEN=sk-secret-value-9999'
    const sealed = seal(key, secret)
    expect(sealed.toString('utf8')).not.toContain('sk-secret-value-9999')
    expect(unseal(key, sealed)).toBe(secret)
    expect(() => unseal(Buffer.alloc(32, 0x24), sealed)).toThrow()

    const tampered = Buffer.from(sealed)
    tampered[tampered.length - 1] ^= 0xff
    expect(() => unseal(key, tampered)).toThrow()

    expect(backupKey(key.toString('base64'))?.equals(key)).toBe(true)
    expect(backupKey(Buffer.alloc(16, 1).toString('base64'))).toBeNull()
    expect(backupKey(123)).toBeNull()
  })

  it('rejects path-traversal blob ids in SealedBlobStore', async () => {
    const dir = await makeTempDir()
    const store = new SealedBlobStore(dir, () => Buffer.alloc(32, 3))
    await expect(store.unsealText('../outside')).rejects.toThrow(/Invalid sealed backup id/)
  })

  it('refuses to modify config files when no backup key is available', async () => {
    const root = await makeTempDir()
    const file = path.join(root, 'settings.json')
    const original = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'sk-orig' } })
    await writeFile(file, original, 'utf8')

    const backups = new SealedConfigBackups({
      folder: path.join(root, 'data', 'provider-terminal-backups'),
      ledger: providerTerminalBackupsFile(path.join(root, 'data'), () => {}),
      log: () => {},
      key: () => null,
    })

    await expect(
      backups.writeFile({
        agentId: 'claude-code',
        file,
        reason: 'write',
        nextText: () => '{"changed":true}',
      }),
    ).rejects.toThrow(/sealed backup/)
    expect(await readFile(file, 'utf8')).toBe(original)
  })

  it('lazily loads the backup key, records encrypted backups on every edit, rotates old snapshots while keeping first, and restores accurately', async () => {
    const root = await makeTempDir()
    const dataPath = path.join(root, 'data')
    const backupFolder = path.join(dataPath, 'provider-terminal-backups')
    const file = path.join(root, 'settings.json')
    const initialSecret = 'sk-initial-top-secret-1111'
    const original = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: initialSecret } }, null, 2)
    await writeFile(file, original, 'utf8')

    let loadedKey: Buffer | null = null
    let ensureCalls = 0
    const backups = new SealedConfigBackups({
      folder: backupFolder,
      ledger: providerTerminalBackupsFile(dataPath, () => {}),
      log: () => {},
      key: () => loadedKey,
      ensureKey: async () => {
        ensureCalls += 1
        loadedKey = Buffer.alloc(32, 9)
      },
      maxBackups: 2,
    })

    // First write triggers lazy ensureKey and records `first: true`.
    const r1 = await backups.writeFile({
      agentId: 'claude-code',
      file,
      reason: 'write',
      nextText: () => JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'sk-v2-secret-2222' } }),
    })
    expect(ensureCalls).toBe(1)
    expect(r1.written).toBe(true)
    expect(r1.backupId).toBeTruthy()

    // No plaintext sidecar backup may ever exist beside the config file.
    await expect(stat(`${file}.kettu-backup`)).rejects.toThrow()

    // Three more edits trigger rotation (maxBackups: 2 incremental + 1 first = 3 retained).
    await backups.writeFile({
      agentId: 'claude-code',
      file,
      reason: 'update',
      nextText: () => JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'sk-v3-secret-3333' } }),
    })
    await backups.writeFile({
      agentId: 'claude-code',
      file,
      reason: 'update',
      nextText: () => JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'sk-v4-secret-4444' } }),
    })
    await backups.writeFile({
      agentId: 'claude-code',
      file,
      reason: 'clear',
      nextText: () => '{}',
    })

    const list = await backups.list('claude-code')
    expect(list).toHaveLength(3)
    const first = list.find((item) => item.first)
    expect(first?.id).toBe(r1.backupId)

    // Verify all sealed blobs on disk are encrypted (no plaintext secrets) and pruned to 3 files.
    const blobFiles = (await readdir(backupFolder)).filter((name) => name.endsWith('.bin'))
    expect(blobFiles).toHaveLength(3)
    for (const blobFile of blobFiles) {
      const raw = await readFile(path.join(backupFolder, blobFile))
      const text = raw.toString('utf8')
      expect(text).not.toContain(initialSecret)
      expect(text).not.toContain('sk-v2-secret-2222')
      expect(text).not.toContain('sk-v3-secret-3333')
      expect(text).not.toContain('sk-v4-secret-4444')
    }

    // Re-open with a fresh SealedConfigBackups instance to verify persisted ledger + restore.
    const reopened = new SealedConfigBackups({
      folder: backupFolder,
      ledger: providerTerminalBackupsFile(dataPath, () => {}),
      log: () => {},
      key: () => loadedKey,
    })
    await reopened.restore('claude-code', first!.id)
    expect(await readFile(file, 'utf8')).toBe(original)

    // Restore itself recorded a pre-restore backup entry.
    const afterRestore = await reopened.list('claude-code')
    expect(afterRestore[0]?.reason).toBe('restore')
  })

  it('removes a newly created config file when restoring a snapshot taken before it existed', async () => {
    const root = await makeTempDir()
    const dataPath = path.join(root, 'data')
    const file = path.join(root, 'nested', 'config.toml')
    const key = Buffer.alloc(32, 5)
    const backups = new SealedConfigBackups({
      folder: path.join(dataPath, 'provider-terminal-backups'),
      ledger: providerTerminalBackupsFile(dataPath, () => {}),
      log: () => {},
      key: () => key,
    })

    const written = await backups.writeFile({
      agentId: 'codex',
      file,
      reason: 'write',
      nextText: (before) => {
        expect(before).toBeNull()
        return 'model = "gpt-5"\n'
      },
    })
    expect(await readFile(file, 'utf8')).toBe('model = "gpt-5"\n')

    await backups.restore('codex', written.backupId!)
    await expect(stat(file)).rejects.toThrow()
  })

  it('does not record a backup or modify the file when nextText throws or makes no changes', async () => {
    const root = await makeTempDir()
    const dataPath = path.join(root, 'data')
    const file = path.join(root, 'settings.json')
    await mkdir(dataPath, { recursive: true })
    await writeFile(file, '{"ok":true}', 'utf8')

    const backups = new SealedConfigBackups({
      folder: path.join(dataPath, 'provider-terminal-backups'),
      ledger: providerTerminalBackupsFile(dataPath, () => {}),
      log: () => {},
      key: () => Buffer.alloc(32, 11),
    })

    const noop = await backups.writeFile({
      agentId: 'claude-code',
      file,
      reason: 'write',
      nextText: (before) => before,
    })
    expect(noop).toEqual({ written: false, backupId: null })
    expect(await backups.list('claude-code')).toEqual([])

    await expect(
      backups.writeFile({
        agentId: 'claude-code',
        file,
        reason: 'write',
        nextText: () => {
          throw new Error('corrupt config')
        },
      }),
    ).rejects.toThrow('corrupt config')
    expect(await backups.list('claude-code')).toEqual([])
  })

  it('reverts the config file, keeps pruned blobs intact, and rejects when ledger persistence fails', async () => {
    const root = await makeTempDir()
    const dataPath = path.join(root, 'data')
    const backupFolder = path.join(dataPath, 'provider-terminal-backups')
    const ledgerPath = path.join(dataPath, 'state', 'provider-terminal-backups.json')
    const file = path.join(root, 'settings.json')
    const key = Buffer.alloc(32, 7)
    const v1 = '{"v":1}'
    const v2 = '{"v":2}'
    const v3 = '{"v":3}'
    await writeFile(file, v1, 'utf8')

    let failFirstLedger = false
    const makeLedger = (canFail: boolean) =>
      new JsonFile<SealedConfigBackupLedger>({
        file: ledgerPath,
        version: 1,
        migrations: {},
        log: () => {},
        empty: () => ({ version: 1, agents: {} }),
        retryMs: 60_000,
        parse: ({ agents }) => ({
          version: 1,
          agents: agents as SealedConfigBackupLedger['agents'],
        }),
        writeFile: async (target, contents) => {
          if (canFail && failFirstLedger) {
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
          }
          await writeFileAtomic(target, contents)
        },
      })

    const backups = new SealedConfigBackups({
      folder: backupFolder,
      ledger: makeLedger(true),
      log: () => {},
      key: () => key,
      maxBackups: 1,
    })

    const r1 = await backups.writeFile({
      agentId: 'claude-code',
      file,
      reason: 'write',
      nextText: () => v2,
    })
    const r2 = await backups.writeFile({
      agentId: 'claude-code',
      file,
      reason: 'update',
      nextText: () => v3,
    })
    const blobsBefore = (await readdir(backupFolder)).filter((name) => name.endsWith('.bin')).sort()
    expect(blobsBefore).toHaveLength(2)

    // Next edit would prune r2's blob; fail ledger persistence so neither pruning nor edit commits.
    failFirstLedger = true
    await expect(
      backups.writeFile({
        agentId: 'claude-code',
        file,
        reason: 'update',
        nextText: () => '{"v":4}',
      }),
    ).rejects.toThrow(/backup record/i)

    // Config file was reverted to v3, in-process list is unchanged, and blobs are intact with no orphan.
    expect(await readFile(file, 'utf8')).toBe(v3)
    expect((await backups.list('claude-code')).map((b) => b.id)).toEqual([r2.backupId, r1.backupId])
    const blobsAfter = (await readdir(backupFolder)).filter((name) => name.endsWith('.bin')).sort()
    expect(blobsAfter).toEqual(blobsBefore)

    // Re-opening from disk confirms r2 (which would have been pruned) is still restorable.
    const reopened = new SealedConfigBackups({
      folder: backupFolder,
      ledger: makeLedger(false),
      log: () => {},
      key: () => key,
      maxBackups: 1,
    })
    await reopened.restore('claude-code', r2.backupId!)
    expect(await readFile(file, 'utf8')).toBe(v2)
    await reopened.restore('claude-code', r1.backupId!)
    expect(await readFile(file, 'utf8')).toBe(v1)
  })

  it('removes a newly created config file when rolling back a failed ledger write', async () => {
    const root = await makeTempDir()
    const dataPath = path.join(root, 'data')
    const file = path.join(root, 'new-config.toml')
    const ledger = new JsonFile<SealedConfigBackupLedger>({
      file: path.join(dataPath, 'state', 'provider-terminal-backups.json'),
      version: 1,
      migrations: {},
      log: () => {},
      empty: () => ({ version: 1, agents: {} }),
      retryMs: 60_000,
      parse: () => ({ version: 1, agents: {} }),
      writeFile: async () => {
        throw new Error('disk full')
      },
    })
    const backups = new SealedConfigBackups({
      folder: path.join(dataPath, 'provider-terminal-backups'),
      ledger,
      log: () => {},
      key: () => Buffer.alloc(32, 8),
    })

    await expect(
      backups.writeFile({
        agentId: 'codex',
        file,
        reason: 'write',
        nextText: () => 'model = "gpt-5"\n',
      }),
    ).rejects.toThrow(/backup record/i)
    await expect(stat(file)).rejects.toThrow()
    expect(await backups.list('codex')).toEqual([])
  })

  it('leaves the config file untouched and says so if another writer changed it before rollback', async () => {
    const root = await makeTempDir()
    const dataPath = path.join(root, 'data')
    const file = path.join(root, 'settings.json')
    await writeFile(file, '{"v":1}', 'utf8')

    let externalWrote = false
    const ledger = new JsonFile<SealedConfigBackupLedger>({
      file: path.join(dataPath, 'state', 'provider-terminal-backups.json'),
      version: 1,
      migrations: {},
      log: () => {},
      empty: () => ({ version: 1, agents: {} }),
      retryMs: 60_000,
      parse: () => ({ version: 1, agents: {} }),
      writeFile: async () => {
        if (!externalWrote) {
          externalWrote = true
          await writeFile(file, '{"external":true}', 'utf8')
        }
        throw new Error('disk full')
      },
    })
    const backups = new SealedConfigBackups({
      folder: path.join(dataPath, 'provider-terminal-backups'),
      ledger,
      log: () => {},
      key: () => Buffer.alloc(32, 10),
    })

    await expect(
      backups.writeFile({
        agentId: 'claude-code',
        file,
        reason: 'write',
        nextText: () => '{"v":2}',
      }),
    ).rejects.toThrow(/changed|untouched/i)
    expect(await readFile(file, 'utf8')).toBe('{"external":true}')
  })

  it('refuses to modify config files when the backup ledger is from a newer version (read-only)', async () => {
    const root = await makeTempDir()
    const dataPath = path.join(root, 'data')
    const stateDir = path.join(dataPath, 'state')
    const backupFolder = path.join(dataPath, 'provider-terminal-backups')
    const file = path.join(root, 'settings.json')
    const original = '{"keep":"untouched"}'
    await mkdir(stateDir, { recursive: true })
    await writeFile(
      path.join(stateDir, 'provider-terminal-backups.json'),
      JSON.stringify({ version: 2, agents: {} }),
      'utf8',
    )
    await writeFile(file, original, 'utf8')

    const backups = new SealedConfigBackups({
      folder: backupFolder,
      ledger: providerTerminalBackupsFile(dataPath, () => {}),
      log: () => {},
      key: () => Buffer.alloc(32, 12),
    })

    await expect(
      backups.writeFile({
        agentId: 'claude-code',
        file,
        reason: 'write',
        nextText: () => '{"changed":true}',
      }),
    ).rejects.toThrow(/newer version|read-only/i)
    expect(await readFile(file, 'utf8')).toBe(original)
    await expect(stat(backupFolder)).rejects.toThrow()
  })

  it('reverts restored files and keeps backups intact when restore() ledger persistence fails', async () => {
    const root = await makeTempDir()
    const dataPath = path.join(root, 'data')
    const backupFolder = path.join(dataPath, 'provider-terminal-backups')
    const ledgerPath = path.join(dataPath, 'state', 'provider-terminal-backups.json')
    const file = path.join(root, 'settings.json')
    const key = Buffer.alloc(32, 13)
    await writeFile(file, '{"v":1}', 'utf8')

    let failWrite = false
    const ledger = new JsonFile<SealedConfigBackupLedger>({
      file: ledgerPath,
      version: 1,
      migrations: {},
      log: () => {},
      empty: () => ({ version: 1, agents: {} }),
      retryMs: 60_000,
      parse: ({ agents }) => ({
        version: 1,
        agents: agents as SealedConfigBackupLedger['agents'],
      }),
      writeFile: async (target, contents) => {
        if (failWrite) throw new Error('ENOSPC')
        await writeFileAtomic(target, contents)
      },
    })
    const backups = new SealedConfigBackups({
      folder: backupFolder,
      ledger,
      log: () => {},
      key: () => key,
      maxBackups: 1,
    })

    const r1 = await backups.writeFile({
      agentId: 'claude-code',
      file,
      reason: 'write',
      nextText: () => '{"v":2}',
    })
    const r2 = await backups.writeFile({
      agentId: 'claude-code',
      file,
      reason: 'update',
      nextText: () => '{"v":3}',
    })
    const blobsBefore = (await readdir(backupFolder)).filter((name) => name.endsWith('.bin')).sort()

    failWrite = true
    await expect(backups.restore('claude-code', r1.backupId!)).rejects.toThrow(/backup record/i)
    expect(await readFile(file, 'utf8')).toBe('{"v":3}')
    expect((await backups.list('claude-code')).map((b) => b.id)).toEqual([r2.backupId, r1.backupId])
    expect((await readdir(backupFolder)).filter((name) => name.endsWith('.bin')).sort()).toEqual(
      blobsBefore,
    )
  })
})
