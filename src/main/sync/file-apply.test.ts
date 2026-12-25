// Collision and platform-name checks when applying synced commands, roles, and workflows to disk.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '../settings'
import { InMemorySyncKeyStore } from './crypto'
import { applySyncFileOps, sanitizeSyncFileStem } from './file-apply'
import { DesktopLocalSyncAdapter } from './local-adapter'
import { ConfigSyncManager, type SyncApplyItemOutcome } from './manager'
import { FakeVault } from './testing/fakes'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup()
  }
})

async function makeDirs() {
  const root = await mkdtemp(join(tmpdir(), 'kettu-file-apply-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const commandsDir = join(root, 'commands')
  const rolesDir = join(root, 'roles')
  const workflowsDir = join(root, 'workflows')
  await Promise.all([
    mkdir(commandsDir, { recursive: true }),
    mkdir(rolesDir, { recursive: true }),
    mkdir(workflowsDir, { recursive: true }),
  ])
  return { root, commandsDir, rolesDir, workflowsDir }
}

const wf = (id: string, content: string) => ({
  id,
  name: id,
  description: '',
  format: 1,
  content,
})

describe('applySyncFileOps collision and filename guards', () => {
  it('keeps the first item and fails colliding upserts across leading dots, case, truncation, and NFC', async () => {
    const { commandsDir, rolesDir, workflowsDir } = await makeDirs()
    const long1 = `${'a'.repeat(120)}1`
    const long2 = `${'a'.repeat(120)}2`
    const upsertOutcomes: SyncApplyItemOutcome[] = []
    const deleteOutcomes: SyncApplyItemOutcome[] = []
    const workflowDeletes: string[] = []

    await applySyncFileOps({
      commandsDir,
      rolesDir,
      workflowsDir,
      commandRoleUpserts: [
        {
          itemId: 'command:.hidden',
          item: { id: '.hidden', kind: 'command', name: '.hidden', content: 'dot-hidden' },
        },
        {
          itemId: 'command:hidden',
          item: { id: 'hidden', kind: 'command', name: 'hidden', content: 'plain-hidden' },
        },
        {
          itemId: 'command:Foo',
          item: { id: 'Foo', kind: 'command', name: 'Foo', content: 'upper-foo' },
        },
        {
          itemId: 'command:foo',
          item: { id: 'foo', kind: 'command', name: 'foo', content: 'lower-foo' },
        },
        {
          itemId: `command:${long1}`,
          item: { id: long1, kind: 'command', name: long1, content: 'long-one' },
        },
        {
          itemId: `command:${long2}`,
          item: { id: long2, kind: 'command', name: long2, content: 'long-two' },
        },
        {
          itemId: 'command:caf\u00e9',
          item: { id: 'caf\u00e9', kind: 'command', name: 'caf\u00e9', content: 'nfc-cafe' },
        },
        {
          itemId: 'command:CAFE\u0301',
          item: { id: 'CAFE\u0301', kind: 'command', name: 'CAFE\u0301', content: 'nfd-upper' },
        },
        // Same stem in rolesDir does not collide with commandsDir.
        {
          itemId: 'role:Foo',
          item: { id: 'Foo', kind: 'role', name: 'Foo', content: 'role-foo' },
        },
      ],
      workflowUpserts: [
        {
          itemId: '.deploy',
          item: wf('.deploy', 'name: dot-deploy\n'),
          stem: sanitizeSyncFileStem('.deploy'),
        },
        {
          itemId: 'deploy',
          item: wf('deploy', 'name: plain-deploy\n'),
          stem: sanitizeSyncFileStem('deploy'),
        },
      ],
      commandRoleDeletes: [],
      workflowFileDeletes: [],
      upsertOutcomes,
      deleteOutcomes,
      workflowDeletes,
    })

    // First arrival won for every colliding group; no silent overwrite occurred.
    expect(await readFile(join(commandsDir, 'hidden.md'), 'utf8')).toBe('dot-hidden')
    expect(await readFile(join(commandsDir, 'Foo.md'), 'utf8')).toBe('upper-foo')
    expect(await readFile(join(commandsDir, `${'a'.repeat(120)}.md`), 'utf8')).toBe('long-one')
    expect(await readFile(join(commandsDir, 'caf-.md'), 'utf8')).toBe('nfc-cafe')
    expect(await readFile(join(rolesDir, 'Foo.md'), 'utf8')).toBe('role-foo')
    expect(await readFile(join(workflowsDir, 'deploy.yaml'), 'utf8')).toBe('name: dot-deploy\n')

    expect(upsertOutcomes).toEqual([
      expect.objectContaining({
        domain: 'commands-roles',
        itemId: 'command:hidden',
        status: 'failed',
        reason: expect.stringContaining('.hidden'),
      }),
      expect.objectContaining({
        domain: 'commands-roles',
        itemId: 'command:foo',
        status: 'failed',
        reason: expect.stringContaining('Foo'),
      }),
      expect.objectContaining({
        domain: 'commands-roles',
        itemId: `command:${long2}`,
        status: 'failed',
        reason: expect.stringContaining(long1),
      }),
      expect.objectContaining({
        domain: 'commands-roles',
        itemId: 'command:CAFE\u0301',
        status: 'failed',
        reason: expect.stringContaining('caf\u00e9'),
      }),
      expect.objectContaining({
        domain: 'workflows',
        itemId: 'deploy',
        status: 'failed',
        reason: expect.stringContaining('.deploy'),
      }),
    ])
  })

  it('protects existing disk files from colliding upserts and colliding deletes', async () => {
    const { commandsDir, rolesDir, workflowsDir } = await makeDirs()
    await writeFile(join(commandsDir, 'hidden.md'), 'keep-hidden')
    await writeFile(join(commandsDir, 'Foo.md'), 'keep-Foo')
    await writeFile(join(workflowsDir, 'ship.yaml'), 'name: keep-ship\n')

    const upsertOutcomes: SyncApplyItemOutcome[] = []
    const deleteOutcomes: SyncApplyItemOutcome[] = []
    const workflowDeletes: string[] = []

    await applySyncFileOps({
      commandsDir,
      rolesDir,
      workflowsDir,
      commandRoleUpserts: [
        {
          itemId: 'command:.hidden',
          item: { id: '.hidden', kind: 'command', name: '.hidden', content: 'overwrite-attempt' },
        },
        {
          itemId: 'command:foo',
          item: { id: 'foo', kind: 'command', name: 'foo', content: 'overwrite-foo' },
        },
      ],
      workflowUpserts: [
        {
          itemId: 'Ship',
          item: wf('Ship', 'name: overwrite-ship\n'),
          stem: sanitizeSyncFileStem('Ship'),
        },
      ],
      commandRoleDeletes: [
        { itemId: 'command:.hidden', kind: 'command', stem: 'hidden' },
        { itemId: 'command:foo', kind: 'command', stem: 'foo' },
      ],
      workflowFileDeletes: [{ itemId: '.ship', stem: 'ship' }],
      upsertOutcomes,
      deleteOutcomes,
      workflowDeletes,
    })

    // Existing disk files are completely untouched by both colliding upserts and colliding deletes.
    expect(await readFile(join(commandsDir, 'hidden.md'), 'utf8')).toBe('keep-hidden')
    expect(await readFile(join(commandsDir, 'Foo.md'), 'utf8')).toBe('keep-Foo')
    expect(await readFile(join(workflowsDir, 'ship.yaml'), 'utf8')).toBe('name: keep-ship\n')

    expect(upsertOutcomes).toEqual([
      expect.objectContaining({
        domain: 'commands-roles',
        itemId: 'command:.hidden',
        status: 'failed',
        reason: expect.stringContaining('hidden'),
      }),
      expect.objectContaining({
        domain: 'commands-roles',
        itemId: 'command:foo',
        status: 'failed',
        reason: expect.stringContaining('Foo'),
      }),
      expect.objectContaining({
        domain: 'workflows',
        itemId: 'Ship',
        status: 'failed',
        reason: expect.stringContaining('ship'),
      }),
    ])
    expect(deleteOutcomes).toEqual([
      expect.objectContaining({
        domain: 'commands-roles',
        itemId: 'command:.hidden',
        status: 'failed',
        reason: expect.stringContaining('hidden'),
      }),
      expect.objectContaining({
        domain: 'commands-roles',
        itemId: 'command:foo',
        status: 'failed',
        reason: expect.stringContaining('Foo'),
      }),
      expect.objectContaining({
        domain: 'workflows',
        itemId: '.ship',
        status: 'failed',
        reason: expect.stringContaining('ship'),
      }),
    ])
    expect(workflowDeletes).toEqual([])
  })

  it('rejects Windows reserved names only on win32 and allows them on POSIX', async () => {
    const winDirs = await makeDirs()
    const winUpserts: SyncApplyItemOutcome[] = []
    const winDeletes: SyncApplyItemOutcome[] = []
    await applySyncFileOps({
      ...winDirs,
      platform: 'win32',
      commandRoleUpserts: [
        { itemId: 'command:CON', item: { id: 'CON', kind: 'command', name: 'CON', content: 'x' } },
        {
          itemId: 'command:lpt9',
          item: { id: 'lpt9', kind: 'command', name: 'lpt9', content: 'x' },
        },
        {
          itemId: 'command:safe',
          item: { id: 'safe', kind: 'command', name: 'safe', content: 'ok' },
        },
      ],
      workflowUpserts: [
        {
          itemId: 'AUX.extra',
          item: wf('AUX.extra', 'x\n'),
          stem: 'AUX.extra',
        },
      ],
      commandRoleDeletes: [{ itemId: 'command:NUL', kind: 'command', stem: 'NUL' }],
      workflowFileDeletes: [{ itemId: 'PRN', stem: 'PRN' }],
      upsertOutcomes: winUpserts,
      deleteOutcomes: winDeletes,
      workflowDeletes: [],
    })
    expect(await readdir(winDirs.commandsDir)).toEqual(['safe.md'])
    expect(await readdir(winDirs.workflowsDir)).toEqual([])
    expect(winUpserts.map((o) => [o.itemId, o.status])).toEqual([
      ['command:CON', 'failed'],
      ['command:lpt9', 'failed'],
      ['AUX.extra', 'failed'],
    ])
    expect(winDeletes.map((o) => [o.itemId, o.status])).toEqual([
      ['command:NUL', 'failed'],
      ['PRN', 'failed'],
    ])

    const linuxDirs = await makeDirs()
    const linuxUpserts: SyncApplyItemOutcome[] = []
    await applySyncFileOps({
      ...linuxDirs,
      platform: 'linux',
      commandRoleUpserts: [
        { itemId: 'command:CON', item: { id: 'CON', kind: 'command', name: 'CON', content: 'ok' } },
      ],
      workflowUpserts: [{ itemId: 'AUX', item: wf('AUX', 'name: aux\n'), stem: 'AUX' }],
      commandRoleDeletes: [],
      workflowFileDeletes: [],
      upsertOutcomes: linuxUpserts,
      deleteOutcomes: [],
      workflowDeletes: [],
    })
    expect(linuxUpserts).toEqual([])
    expect(await readFile(join(linuxDirs.commandsDir, 'CON.md'), 'utf8')).toBe('ok')
    expect(await readFile(join(linuxDirs.workflowsDir, 'AUX.yaml'), 'utf8')).toBe('name: aux\n')
  })

  it('preserves repeated syncs, content edits, and case-only renames end-to-end', async () => {
    const { commandsDir, rolesDir, workflowsDir } = await makeDirs()
    await writeFile(join(commandsDir, 'Foo.md'), 'v1')
    await writeFile(join(workflowsDir, 'Ship.yaml'), 'name: v1\n')

    // Content edit on the same file succeeds.
    const editOutcomes: SyncApplyItemOutcome[] = []
    await applySyncFileOps({
      commandsDir,
      rolesDir,
      workflowsDir,
      commandRoleUpserts: [
        { itemId: 'command:Foo', item: { id: 'Foo', kind: 'command', name: 'Foo', content: 'v2' } },
      ],
      workflowUpserts: [{ itemId: 'Ship', item: wf('Ship', 'name: v2\n'), stem: 'Ship' }],
      commandRoleDeletes: [],
      workflowFileDeletes: [],
      upsertOutcomes: editOutcomes,
      deleteOutcomes: [],
      workflowDeletes: [],
    })
    expect(editOutcomes).toEqual([])
    expect(await readFile(join(commandsDir, 'Foo.md'), 'utf8')).toBe('v2')
    expect(await readFile(join(workflowsDir, 'Ship.yaml'), 'utf8')).toBe('name: v2\n')

    // Case-only rename (delete old case + upsert new case in one batch) succeeds cleanly.
    const renameUpserts: SyncApplyItemOutcome[] = []
    const renameDeletes: SyncApplyItemOutcome[] = []
    await applySyncFileOps({
      commandsDir,
      rolesDir,
      workflowsDir,
      commandRoleUpserts: [
        { itemId: 'command:foo', item: { id: 'foo', kind: 'command', name: 'foo', content: 'v3' } },
      ],
      workflowUpserts: [{ itemId: 'ship', item: wf('ship', 'name: v3\n'), stem: 'ship' }],
      commandRoleDeletes: [{ itemId: 'command:Foo', kind: 'command', stem: 'Foo' }],
      workflowFileDeletes: [{ itemId: 'Ship', stem: 'Ship' }],
      upsertOutcomes: renameUpserts,
      deleteOutcomes: renameDeletes,
      workflowDeletes: [],
    })
    expect(renameUpserts).toEqual([])
    expect(renameDeletes).toEqual([
      { domain: 'commands-roles', itemId: 'command:Foo', status: 'applied' },
      { domain: 'workflows', itemId: 'Ship', status: 'applied' },
    ])
    expect(await readdir(commandsDir)).toEqual(['foo.md'])
    expect(await readFile(join(commandsDir, 'foo.md'), 'utf8')).toBe('v3')
    expect(await readdir(workflowsDir)).toEqual(['ship.yaml'])
    expect(await readFile(join(workflowsDir, 'ship.yaml'), 'utf8')).toBe('name: v3\n')

    // End-to-end two-device sync with FakeVault: deleting .hidden on device A never deletes hidden.md on device B.
    const vault = new FakeVault()
    const keyStore = new InMemorySyncKeyStore()
    await keyStore.saveKey('acc', new Uint8Array(32).fill(9))
    const makeDevice = async (deviceId: string) => {
      const root = await mkdtemp(join(tmpdir(), `kettu-sync-11756-${deviceId}-`))
      cleanups.push(() => rm(root, { recursive: true, force: true }))
      const cmdDir = join(root, 'marketplace', 'commands')
      await mkdir(cmdDir, { recursive: true })
      const manager = new ConfigSyncManager({
        accountId: 'acc',
        deviceId,
        dataDir: join(root, 'sync'),
        keyStore,
        backend: vault,
        adapter: new DesktopLocalSyncAdapter({
          userDataPath: root,
          settings: await SettingsStore.load(root),
        }),
        enabledDomains: ['commands-roles'],
        requireExecutableGate: false,
      })
      return { root, cmdDir, manager }
    }
    const devA = await makeDevice('a')
    const devB = await makeDevice('b')
    await writeFile(join(devB.cmdDir, 'hidden.md'), 'local-hidden')
    await writeFile(join(devA.cmdDir, '.hidden.md'), 'dot-hidden')
    expect(await devA.manager.sync()).toMatchObject({ status: 'ok' })
    await devB.manager.sync()
    // Device B keeps its existing hidden.md instead of overwriting it with .hidden.
    expect(await readFile(join(devB.cmdDir, 'hidden.md'), 'utf8')).toBe('local-hidden')

    // Device A deletes .hidden.md and syncs; Device B must NOT delete hidden.md.
    await rm(join(devA.cmdDir, '.hidden.md'))
    await devA.manager.sync()
    await devB.manager.sync()
    expect(await readFile(join(devB.cmdDir, 'hidden.md'), 'utf8')).toBe('local-hidden')
  })
})
