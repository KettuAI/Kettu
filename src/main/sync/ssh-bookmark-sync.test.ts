// Two computers that sync SSH bookmarks through a cloud in memory, each with a vault of its own.

import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '../settings'
import { SshSecretsStore } from '../ssh-secrets'
import { SshVault, sshVaultFile } from '../ssh-vault'
import { InMemorySyncKeyStore } from './crypto'
import { DesktopLocalSyncAdapter } from './local-adapter'
import { ConfigSyncManager } from './manager'
import { SyncBackupStore } from './merge'
import { FakeVault, SettingsAdapter } from './testing/fakes'

const KEY_ONE = `SHA256:${'A'.repeat(43)}`
const KEY_TWO = `SHA256:${'B'.repeat(43)}`
const BOOKMARK = {
  alias: 'build-box',
  host: '192.0.2.10',
  port: 22,
  username: 'ops',
  groups: [],
  tier: 'standard' as const,
  note: '',
}
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

/** The shared vault in memory names an item by its id alone; bookmarks are in two domains. */
class DomainVault extends FakeVault {
  override async list(params?: { since?: number }) {
    const listed = await super.list(params)
    return {
      ...listed,
      items: listed.items.map((item) => ({ ...item, itemId: item.itemId.split('\0')[1]! })),
    }
  }

  override get(domain: string, itemId: string) {
    return super.get(domain, `${domain}\0${itemId}`)
  }

  override put(params: Parameters<FakeVault['put']>[0]) {
    return super.put({ ...params, itemId: `${params.domain}\0${params.itemId}` })
  }
}

let root: string
let vault: DomainVault
let now: number

async function createDevice(name: string) {
  const dir = path.join(root, name)
  await mkdir(dir, { recursive: true })
  const secrets = await SshSecretsStore.load({
    file: path.join(dir, 'ssh-secrets.json'),
    cipher: null,
    changed: () => {},
    log,
  })
  const ssh = await SshVault.load({
    file: sshVaultFile(dir),
    secrets,
    changed: () => {},
    log,
    sshConfig: { home: dir, file: path.join(dir, 'ssh-config') },
  })
  const adapter = new DesktopLocalSyncAdapter({
    userDataPath: dir,
    settings: await SettingsStore.load(dir),
    sshVault: ssh,
    log,
  })
  const manager = new ConfigSyncManager({
    accountId: 'account',
    deviceId: `device-${name}`,
    dataDir: path.join(dir, 'sync'),
    keyStore: new InMemorySyncKeyStore(),
    backend: vault,
    adapter,
    enabledDomains: ['optional', 'hosts-network'],
    optionalDomains: { sshBookmarks: true },
    now: () => now,
  })
  const server = () => ssh.snapshot().servers[0]
  return {
    dir,
    ssh,
    manager,
    server,
    trust: (fingerprint: string) =>
      ssh.trustHostKeys([{ serverId: server()!.id, algorithm: 'ssh-ed25519', fingerprint }]),
    sync: async (automatic = true) => {
      now += 1000
      const result = await manager.sync({ automatic })
      expect(result.status).toBe('ok')
      return result
    },
  }
}

type Device = Awaited<ReturnType<typeof createDevice>>

async function createPair(): Promise<[Device, Device]> {
  const a = await createDevice('a')
  const b = await createDevice('b')
  const { recoveryCode } = await a.manager.initializeNewKey()
  await b.manager.importRecoveryCode(recoveryCode)
  return [a, b]
}

/** Lets both sync in turn, as each does when it hears of the other's upload. */
async function settle(a: Device, b: Device, rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await a.sync()
    await b.sync()
  }
}

/** Expects that neither computer has anything left to say to the other. */
async function expectQuiet(a: Device, b: Device): Promise<void> {
  const uploads = vault.puts
  await settle(a, b, 3)
  expect(vault.puts).toBe(uploads)
  expect(await a.manager.pendingLocalChanges()).toBeNull()
  expect(await b.manager.pendingLocalChanges()).toBeNull()
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kettu-bookmark-sync-'))
  vault = new DomainVault()
  now = 1_790_000_000_000
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('an SSH bookmark on two computers', () => {
  it('takes the host key the other computer verified, and then both are quiet', async () => {
    const [a, b] = await createPair()
    await a.ssh.upsertServer(BOOKMARK)
    await settle(a, b, 1)
    expect(b.server()).toMatchObject({ host: BOOKMARK.host })
    expect(b.server()!.hostKey).toBeUndefined()

    await a.trust(KEY_ONE)
    const uploads = vault.puts
    await settle(a, b)

    expect(b.server()!.hostKey).toMatchObject({ algorithm: 'ssh-ed25519', fingerprint: KEY_ONE })
    // Once for each of the two domains a bookmark is in.
    expect(vault.puts - uploads).toBe(2)
    await expectQuiet(a, b)
    expect(await a.manager.listConflicts()).toEqual([])
    expect(await b.manager.listConflicts()).toEqual([])
  })

  it('sees no change in the same host key verified on both', async () => {
    const [a, b] = await createPair()
    await a.ssh.upsertServer(BOOKMARK)
    await settle(a, b, 1)
    await a.trust(KEY_ONE)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await b.trust(KEY_ONE)
    const verifiedAt = b.server()!.hostKey!.verifiedAt
    await settle(a, b)
    expect(b.server()!.hostKey!.verifiedAt).toBe(verifiedAt)
    expect(await b.manager.listConflicts()).toEqual([])
    await expectQuiet(a, b)
  })

  it('does not take the host key of another address', async () => {
    const [a, b] = await createPair()
    await a.ssh.upsertServer(BOOKMARK)
    await settle(a, b, 1)
    await a.ssh.upsertServer({ ...BOOKMARK, id: a.server()!.id, host: '192.0.2.99' })
    await a.trust(KEY_ONE)
    await settle(a, b)
    expect(b.server()).toMatchObject({ host: '192.0.2.99' })
    expect(b.server()!.hostKey).toBeUndefined()
    await expectQuiet(a, b)
  })

  describe('with another host key on each', () => {
    async function createDisagreeing(): Promise<[Device, Device]> {
      const [a, b] = await createPair()
      await a.ssh.upsertServer(BOOKMARK)
      await a.trust(KEY_ONE)
      await settle(a, b, 1)
      expect(b.server()!.hostKey!.fingerprint).toBe(KEY_ONE)
      await a.trust(KEY_TWO)
      await settle(a, b)
      return [a, b]
    }

    it('keeps both as they are and asks, once', async () => {
      const [a, b] = await createDisagreeing()
      expect(a.server()!.hostKey!.fingerprint).toBe(KEY_TWO)
      expect(b.server()!.hostKey!.fingerprint).toBe(KEY_ONE)
      const conflicts = await b.manager.listConflicts()
      expect(conflicts).toHaveLength(1)
      expect((await b.manager.getStatus()).unresolvedConflicts).toBe(1)
      expect(conflicts[0]).toMatchObject({
        localValue: { hostKey: { fingerprint: KEY_ONE } },
        remoteValue: { hostKey: { fingerprint: KEY_TWO } },
      })
      await expectQuiet(a, b)
    })

    it('takes the other one when the user says so', async () => {
      const [a, b] = await createDisagreeing()
      const [conflict] = await b.manager.listConflicts()
      await b.manager.resolveConflict(conflict!.id, 'remote')
      expect(b.server()!.hostKey).toMatchObject({ fingerprint: KEY_TWO })
      expect(await b.manager.listConflicts()).toEqual([])
      await settle(a, b)
      await expectQuiet(a, b)
    })

    it('asks the other computer when the user keeps this one', async () => {
      const [a, b] = await createDisagreeing()
      const [conflict] = await b.manager.listConflicts()
      await b.manager.resolveConflict(conflict!.id, 'local')
      await settle(a, b)
      expect(b.server()!.hostKey!.fingerprint).toBe(KEY_ONE)
      expect(a.server()!.hostKey!.fingerprint).toBe(KEY_TWO)
      expect(await b.manager.listConflicts()).toEqual([])
      expect(await a.manager.listConflicts()).toHaveLength(1)
      await expectQuiet(a, b)
    })

    it('stops asking once the user trusts the same key here', async () => {
      const [a, b] = await createDisagreeing()
      await b.trust(KEY_TWO)
      await settle(a, b)
      expect(await b.manager.listConflicts()).toEqual([])
      await expectQuiet(a, b)
    })
  })

  it('brings the snapshots a loop left back to the limit', async () => {
    const [a, b] = await createPair()
    await a.ssh.upsertServer(BOOKMARK)
    const backups = path.join(b.dir, 'sync', 'backups')
    await mkdir(backups, { recursive: true })
    const unlimited = new SyncBackupStore(backups, Infinity)
    for (let i = 0; i < 25; i += 1) {
      await unlimited.createBackup({
        reason: 'pre-sync-apply',
        domains: ['optional'],
        itemCount: 1,
        state: { i },
        automatic: true,
        now: now + i,
      })
    }
    const kept = (await unlimited.listBackups()).slice(0, 10).map(({ id }) => id)
    await settle(a, b, 1)
    expect((await b.manager.listBackups()).map(({ id }) => id)).toEqual(kept)
    const files = (await readdir(backups)).filter((name) => name.startsWith('snap_'))
    expect(files.sort()).toEqual(kept.map((id) => `${id}.json`).sort())
  })
})

describe('an item two computers keep changing back', () => {
  function createDeviceWithCommand(name: string, warnings: string[]) {
    const adapter = new SettingsAdapter({})
    const manager = new ConfigSyncManager({
      accountId: 'account',
      deviceId: `device-${name}`,
      dataDir: path.join(root, name),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => now,
      log: { warn: (message) => warnings.push(message) },
    })
    /** Takes what the cloud has, and then changes the command back as something here insists on. */
    const insist = async () => {
      now += 1000
      expect(await manager.sync({ automatic: true })).toMatchObject({ status: 'ok' })
      adapter.commands.set('loop', `as ${name} wants it`)
      expect(await manager.sync({ automatic: true })).toMatchObject({ status: 'ok' })
    }
    return { adapter, manager, insist }
  }

  it('is left out of automatic syncs, says so, and goes on when the user syncs', async () => {
    const warnings: string[] = []
    const a = createDeviceWithCommand('a', warnings)
    const b = createDeviceWithCommand('b', warnings)
    const { recoveryCode } = await a.manager.initializeNewKey()
    await b.manager.importRecoveryCode(recoveryCode)
    for (let i = 0; i < 20; i += 1) {
      await a.insist()
      await b.insist()
    }

    expect(vault.puts).toBeLessThan(15)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('commands-roles/command:loop')
    const all = [a, b]
    const paused = await Promise.all(
      all.map(async (each) => (await each.manager.getStatus()).pausedItems),
    )
    const index = paused.findIndex((items) => items.length > 0)
    expect(paused[index]).toMatchObject([{ domain: 'commands-roles', itemId: 'command:loop' }])
    const { manager, adapter } = all[index]!
    expect(await manager.pendingLocalChanges()).toBeNull()

    // Everything else is still synced.
    adapter.commands.set('other', 'new')
    expect(await manager.sync({ automatic: true })).toMatchObject({ status: 'ok', pushed: 1 })
    expect(await manager.sync()).toMatchObject({ status: 'ok', pushed: 1 })
    expect((await manager.getStatus()).pausedItems).toEqual([])
  })

  it('may be changed in turn over a longer time', async () => {
    const warnings: string[] = []
    const a = createDeviceWithCommand('a', warnings)
    const b = createDeviceWithCommand('b', warnings)
    const { recoveryCode } = await a.manager.initializeNewKey()
    await b.manager.importRecoveryCode(recoveryCode)
    for (let i = 0; i < 10; i += 1) {
      await a.insist()
      await b.insist()
      now += 20 * 60_000
    }
    expect(vault.puts).toBe(20)
    expect(warnings).toEqual([])
  })
})
