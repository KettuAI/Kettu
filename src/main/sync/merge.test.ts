import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SYNC_TOMBSTONE_TTL_MS } from '@shared/config-sync'
import { writeFileAtomic } from '../json-file'
import {
  computeSyncChecksum,
  createActiveRecord,
  createTombstoneRecord,
  mergeCollectionItem,
  pruneExpiredTombstones,
  SyncBackupIndexError,
  SyncBackupStore,
} from './merge'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-sync-merge-'))
  tempDirs.push(dir)
  return dir
}

async function expectBackupIndexError(
  promise: Promise<unknown>,
  code: SyncBackupIndexError['code'],
): Promise<SyncBackupIndexError> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(SyncBackupIndexError)
  const typed = caught as SyncBackupIndexError
  expect(typed.code).toBe(code)
  return typed
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('sync merge engine & local backup rollback', () => {
  it('prevents tombstone resurrection from stale offline devices and prunes expired tombstones after 90 days', () => {
    const baseVal = { id: 'cmd-1', content: '# Deploy\nrun deploy' }
    const baseChecksum = computeSyncChecksum(baseVal)
    const t0 = 1_700_000_000_000

    // 设备 B 长期离线，持有未修改的旧副本
    const staleOfflineLocal = createActiveRecord({
      domain: 'commands-roles',
      itemId: 'command:deploy',
      value: baseVal,
      lamport: 2,
      updatedAt: t0,
      deviceId: 'dev_b',
      baseChecksum,
    })

    // 设备 A 在 t0 + 1000 删除该条目并写入 90 天墓碑
    const remoteTombstone = createTombstoneRecord({
      domain: 'commands-roles',
      itemId: 'command:deploy',
      lamport: 3,
      deletedAt: t0 + 1_000,
      deviceId: 'dev_a',
      baseChecksum,
    })

    const res = mergeCollectionItem(staleOfflineLocal, remoteTombstone, {
      now: t0 + 10 * 24 * 60 * 60 * 1000,
    })
    expect(res.winner).toBe('remote')
    expect(res.conflict).toBeNull()
    expect(res.record.deleted).toBe(true)
    expect(res.record.value).toBeNull()

    // 超过 90 天 TTL 后可安全清理过期墓碑
    const after91Days = t0 + 1_000 + SYNC_TOMBSTONE_TTL_MS + 1
    const pruned = pruneExpiredTombstones({ 'command:deploy': res.record }, after91Days)
    expect(pruned.prunedIds).toEqual(['command:deploy'])
    expect(Object.keys(pruned.kept)).toEqual([])
  })

  it('preserves newer LATER_FIELDS when one side is an earlier-version subset (#9080, #11620)', () => {
    const record = (deviceId: string, value: Record<string, unknown>) =>
      createActiveRecord({
        domain: 'optional',
        itemId: 'model-provider:openai',
        value: { kind: 'model_provider', id: 'openai', ...value },
        lamport: 1,
        updatedAt: 1,
        deviceId,
        baseChecksum: null,
      })
    const newer = record('dev_a', { name: 'OpenAI', endpointsModified: true, routeId: 'cn' })
    const older = record('dev_b', { name: 'OpenAI' })
    // Remote is an earlier-version subset of local -> keep local instead of wiping newer fields.
    const keepLocal = mergeCollectionItem(newer, older)
    expect(keepLocal).toMatchObject({ winner: 'local', conflict: null })
    expect(keepLocal.record.value).toEqual(newer.value)
    // Local is an earlier-version subset of remote -> adopt remote.
    const adoptRemote = mergeCollectionItem(older, newer)
    expect(adoptRemote).toMatchObject({ winner: 'remote', conflict: null })
    expect(adoptRemote.record.value).toEqual(newer.value)
    expect(adoptRemote.record.baseChecksum).toBe(newer.checksum)
    expect(mergeCollectionItem(newer, record('dev_b', { name: 'Other' })).winner).toBe('conflict')
  })

  it('handles every LATER_FIELDS kind directionally and flags concurrent edits as conflicts (#11620)', () => {
    const make = (
      domain: 'optional' | 'secrets',
      itemId: string,
      deviceId: string,
      value: Record<string, unknown>,
      baseChecksum: string | null = null,
    ) =>
      createActiveRecord({
        domain,
        itemId,
        value,
        lamport: 1,
        updatedAt: 100,
        deviceId,
        baseChecksum,
      })

    // 1. model_provider: modelEdits, models[].priceCleared, endpointsModified, routeId
    const mpBase = {
      kind: 'model_provider',
      id: 'openai',
      name: 'OpenAI',
      models: [{ id: 'm1', name: 'M1', price: null }],
    }
    const mp94 = { ...mpBase }
    const mp97 = { ...mpBase, endpointsModified: true, routeId: 'cn' }
    const mp99 = {
      ...mp97,
      models: [{ id: 'm1', name: 'M1', price: null, priceCleared: true }],
    }
    const mpCurrent = {
      ...mp99,
      modelEdits: [{ id: 'm1', fields: ['name'] }],
    }

    // Earlier-version subsets in either direction converge to the newer form.
    for (const [olderVal, newerVal] of [
      [mp94, mp97],
      [mp94, mp99],
      [mp94, mpCurrent],
      [mp97, mp99],
      [mp97, mpCurrent],
      [mp99, mpCurrent],
    ] as const) {
      const olderRec = make('optional', 'model-provider:openai', 'dev_old', olderVal)
      const newerRec = make('optional', 'model-provider:openai', 'dev_new', newerVal)
      const aSeesOld = mergeCollectionItem(newerRec, olderRec)
      expect(aSeesOld).toMatchObject({ winner: 'local', conflict: null })
      expect(aSeesOld.record.value).toEqual(newerVal)

      const oldSeesNew = mergeCollectionItem(olderRec, newerRec)
      expect(oldSeesNew).toMatchObject({ winner: 'remote', conflict: null })
      expect(oldSeesNew.record.value).toEqual(newerVal)
    }

    // Concurrent edits to modelEdits, priceCleared, endpointsModified, and routeId -> conflict.
    const mpEditA = make('optional', 'model-provider:openai', 'dev_a', {
      ...mp99,
      modelEdits: [{ id: 'm1', fields: ['name'] }],
    })
    const mpEditB = make('optional', 'model-provider:openai', 'dev_b', {
      ...mp99,
      modelEdits: [{ id: 'm1', fields: ['price'] }],
    })
    expect(mergeCollectionItem(mpEditA, mpEditB)).toMatchObject({
      winner: 'conflict',
      conflict: { localValue: mpEditA.value, remoteValue: mpEditB.value },
    })

    const mpPriceClearedA = make('optional', 'model-provider:openai', 'dev_a', {
      ...mp97,
      models: [{ id: 'm1', name: 'M1', price: null, priceCleared: true }],
      modelEdits: [],
    })
    const mpPriceClearedB = make('optional', 'model-provider:openai', 'dev_b', {
      ...mp97,
      models: [{ id: 'm1', name: 'M1', price: null }],
      modelEdits: [],
    })
    expect(mergeCollectionItem(mpPriceClearedA, mpPriceClearedB).winner).toBe('conflict')

    const mpEndpointsModA = make('optional', 'model-provider:openai', 'dev_a', {
      ...mpBase,
      endpointsModified: true,
      modelEdits: [],
    })
    const mpEndpointsModB = make('optional', 'model-provider:openai', 'dev_b', {
      ...mpBase,
      endpointsModified: false,
      modelEdits: [],
    })
    expect(mergeCollectionItem(mpEndpointsModA, mpEndpointsModB).winner).toBe('conflict')

    const mpRouteA = make('optional', 'model-provider:openai', 'dev_a', {
      ...mpBase,
      endpointsModified: true,
      routeId: 'cn',
      modelEdits: [],
    })
    const mpRouteB = make('optional', 'model-provider:openai', 'dev_b', {
      ...mpBase,
      endpointsModified: true,
      routeId: 'us',
      modelEdits: [],
    })
    expect(mergeCollectionItem(mpRouteA, mpRouteB).winner).toBe('conflict')

    // 2. provider_key: addresses
    const pkOld = make('secrets', 'provider-key:openai', 'dev_old', {
      kind: 'provider_key',
      providerId: 'openai',
      apiKey: 'key-test-000000000001',
    })
    const pkNewA = make('secrets', 'provider-key:openai', 'dev_a', {
      kind: 'provider_key',
      providerId: 'openai',
      apiKey: 'key-test-000000000001',
      addresses: ['https://a.example.com/v1'],
    })
    const pkNewB = make('secrets', 'provider-key:openai', 'dev_b', {
      kind: 'provider_key',
      providerId: 'openai',
      apiKey: 'key-test-000000000001',
      addresses: ['https://b.example.com/v1'],
    })
    expect(mergeCollectionItem(pkNewA, pkOld)).toMatchObject({ winner: 'local', conflict: null })
    expect(mergeCollectionItem(pkOld, pkNewA)).toMatchObject({ winner: 'remote', conflict: null })
    expect(mergeCollectionItem(pkNewA, pkNewB)).toMatchObject({
      winner: 'conflict',
      conflict: { localValue: pkNewA.value, remoteValue: pkNewB.value },
    })

    // 3. routine: keepAllRunSessions, hold
    const routineBase = {
      kind: 'routine',
      id: 'r-0123456789ab',
      name: 'Check',
      keptRunSessions: 200,
    }
    const routineOld = make('optional', 'routine:r-0123456789ab', 'dev_old', routineBase)
    const routineMid = make('optional', 'routine:r-0123456789ab', 'dev_mid', {
      ...routineBase,
      keepAllRunSessions: true,
    })
    const routineNewA = make('optional', 'routine:r-0123456789ab', 'dev_a', {
      ...routineBase,
      keepAllRunSessions: true,
      hold: null,
    })
    const routineNewB = make('optional', 'routine:r-0123456789ab', 'dev_b', {
      ...routineBase,
      keepAllRunSessions: false,
      hold: null,
    })
    const routineHoldB = make('optional', 'routine:r-0123456789ab', 'dev_b', {
      ...routineBase,
      keepAllRunSessions: true,
      hold: { outside: true, level: 'read' },
    })
    const routineOnlyHoldB = make('optional', 'routine:r-0123456789ab', 'dev_b', {
      ...routineBase,
      hold: { outside: true, level: 'read' },
    })

    expect(mergeCollectionItem(routineNewA, routineOld)).toMatchObject({
      winner: 'local',
      conflict: null,
    })
    expect(mergeCollectionItem(routineOld, routineNewA)).toMatchObject({
      winner: 'remote',
      conflict: null,
    })
    expect(mergeCollectionItem(routineNewA, routineMid)).toMatchObject({
      winner: 'local',
      conflict: null,
    })
    expect(mergeCollectionItem(routineMid, routineNewA)).toMatchObject({
      winner: 'remote',
      conflict: null,
    })
    expect(mergeCollectionItem(routineMid, routineOld)).toMatchObject({
      winner: 'local',
      conflict: null,
    })
    expect(mergeCollectionItem(routineNewA, routineNewB).winner).toBe('conflict')
    expect(mergeCollectionItem(routineNewA, routineHoldB).winner).toBe('conflict')
    expect(mergeCollectionItem(routineMid, routineOnlyHoldB).winner).toBe('conflict')
  })

  it('preserves both local and remote copies on concurrent edits without silent data loss', () => {
    const base = { id: 'role-arch', kind: 'role', name: 'Architect', content: 'v1 prompt' }
    const baseChecksum = computeSyncChecksum(base)

    const localEdited = createActiveRecord({
      domain: 'commands-roles',
      itemId: 'role:role-arch',
      value: { ...base, content: 'v2 local edits' },
      lamport: 4,
      updatedAt: 2000,
      deviceId: 'dev_a',
      baseChecksum,
    })

    const remoteEdited = createActiveRecord({
      domain: 'commands-roles',
      itemId: 'role:role-arch',
      value: { ...base, content: 'v2 remote edits' },
      lamport: 4,
      updatedAt: 2500,
      deviceId: 'dev_b',
      baseChecksum,
    })

    const res = mergeCollectionItem(localEdited, remoteEdited, { now: 3000 })
    expect(res.winner).toBe('conflict')
    expect(res.conflict).not.toBeNull()
    expect(res.conflict?.localValue).toEqual(localEdited.value)
    expect(res.conflict?.remoteValue).toEqual(remoteEdited.value)
    expect(res.conflict?.resolved).toBe(false)
    expect(res.record.value).toEqual(localEdited.value)
    expect(res.conflictCopyItemId).toContain('role:role-arch.conflict-')
  })

  it('creates capped incremental local backups atomically and rolls back cleanly', async () => {
    const dir = await makeTempDir()
    const store = new SyncBackupStore<{ theme: string; count: number }>(dir, 3)

    const s1 = await store.createBackup({
      reason: 'pre-sync-1',
      domains: ['settings'],
      itemCount: 1,
      state: { theme: 'light', count: 1 },
      now: 1001,
    })
    const s2 = await store.createBackup({
      reason: 'pre-sync-2',
      domains: ['settings', 'themes'],
      itemCount: 2,
      state: { theme: 'dark', count: 2 },
      now: 1002,
    })
    const s3 = await store.createBackup({
      reason: 'pre-sync-3',
      domains: ['mcp'],
      itemCount: 3,
      state: { theme: 'dark', count: 3 },
      now: 1003,
    })
    const s4 = await store.createBackup({
      reason: 'pre-sync-4',
      domains: ['workflows'],
      itemCount: 4,
      state: { theme: 'system', count: 4 },
      now: 1004,
    })

    const list = await store.listBackups()
    expect(list.map((s) => s.id)).toEqual([s4.id, s3.id, s2.id])
    expect(await store.readBackup(s1.id)).toBeNull()

    // 确认最旧快照文件已被磁盘清理（仅剩 index.json + 3 个快照文件）
    const diskFiles = await readdir(dir)
    expect(diskFiles.length).toBe(4)

    // 一键回滚到 s2
    let restored: { theme: string; count: number } | null = null
    const rolled = await store.rollback(s2.id, (state) => {
      restored = state
    })
    expect(rolled.id).toBe(s2.id)
    expect(restored).toEqual({ theme: 'dark', count: 2 })
  })

  it('recovers earlier snapshots when index.json is corrupted before creating a new backup (#7570)', async () => {
    const dir = await makeTempDir()
    const store = new SyncBackupStore<{ theme: string; count: number }>(dir, 10)

    const s1 = await store.createBackup({
      reason: 'pre-sync-1',
      domains: ['settings'],
      optionalDomains: {
        botPersonas: true,
        routines: false,
        sshBookmarks: false,
        modelProviders: false,
      },
      itemCount: 1,
      state: { theme: 'light', count: 1 },
      now: 1001,
    })
    const s2 = await store.createBackup({
      reason: 'pre-sync-2',
      domains: ['settings', 'themes'],
      itemCount: 2,
      state: { theme: 'dark', count: 2 },
      now: 1002,
    })
    expect((await store.listBackups()).map((s) => s.id)).toEqual([s2.id, s1.id])

    // Simulate a damaged index while keeping both snapshot files intact on disk.
    const indexPath = join(dir, 'index.json')
    await writeFileAtomic(indexPath, '{')

    // Listing backups while index.json is corrupt recovers both prior snapshots read-only.
    expect((await store.listBackups()).map((s) => s.id)).toEqual([s2.id, s1.id])
    expect(await readFile(indexPath, 'utf8')).toBe('{')

    // Creating a third backup rebuilds index.json with all three snapshots instead of dropping earlier ones.
    const s3 = await store.createBackup({
      reason: 'pre-sync-3',
      domains: ['mcp'],
      itemCount: 3,
      state: { theme: 'system', count: 3 },
      now: 1003,
    })

    const listed = await store.listBackups()
    expect(listed).toEqual([s3, s2, s1])

    // Verify repaired index.json on disk contains all three snapshots in newest-first order.
    const rawIndex = JSON.parse(await readFile(indexPath, 'utf8')) as {
      version: number
      snapshots: Array<{ id: string }>
    }
    expect(rawIndex.version).toBe(1)
    expect(rawIndex.snapshots.map((s) => s.id)).toEqual([s3.id, s2.id, s1.id])

    // Earlier snapshots remain readable and rollback-capable.
    expect((await store.readBackup(s1.id))?.state).toEqual({ theme: 'light', count: 1 })
    let rolledState: { theme: string; count: number } | null = null
    const rolled = await store.rollback(s1.id, (state) => {
      rolledState = state
    })
    expect(rolled).toEqual(s1)
    expect(rolledState).toEqual({ theme: 'light', count: 1 })
  })

  it('applies maxBackups retention cleanly across recovered snapshots when index.json is malformed', async () => {
    const dir = await makeTempDir()
    const store = new SyncBackupStore<{ count: number }>(dir, 3)

    const s1 = await store.createBackup({
      reason: 'pre-sync-1',
      domains: ['settings'],
      itemCount: 1,
      state: { count: 1 },
      now: 1001,
    })
    const s2 = await store.createBackup({
      reason: 'pre-sync-2',
      domains: ['settings'],
      itemCount: 2,
      state: { count: 2 },
      now: 1002,
    })
    const s3 = await store.createBackup({
      reason: 'pre-sync-3',
      domains: ['settings'],
      itemCount: 3,
      state: { count: 3 },
      now: 1003,
    })

    // Corrupt index.json with invalid schema and add unrelated/corrupt side files that must stay untouched.
    await writeFileAtomic(
      join(dir, 'index.json'),
      JSON.stringify({ version: 1, snapshots: [s3, { id: 'broken' }] }),
    )
    await writeFile(join(dir, 'notes.json'), JSON.stringify({ unrelated: true }), 'utf8')
    await writeFile(join(dir, 'snap_999_corrupt0.json'), '{', 'utf8')
    await writeFile(
      join(dir, 'snap_1000_mismatch.json'),
      JSON.stringify({ snapshot: { ...s1, id: 'snap_1000_other' }, state: { count: 0 } }),
      'utf8',
    )
    await writeFile(join(dir, 'snap_1000_partial.json.tmp'), 'partial', 'utf8')

    const s4 = await store.createBackup({
      reason: 'pre-sync-4',
      domains: ['settings'],
      itemCount: 4,
      state: { count: 4 },
      now: 1004,
    })

    expect((await store.listBackups()).map((s) => s.id)).toEqual([s4.id, s3.id, s2.id])
    expect(await store.readBackup(s1.id)).toBeNull()
    expect((await store.readBackup(s2.id))?.state).toEqual({ count: 2 })
    expect((await store.readBackup(s3.id))?.state).toEqual({ count: 3 })

    // Unrelated and unparseable files were ignored during recovery without being deleted.
    const files = await readdir(dir)
    expect(files).toContain('notes.json')
    expect(files).toContain('snap_999_corrupt0.json')
    expect(files).toContain('snap_1000_mismatch.json')
    expect(files).toContain('snap_1000_partial.json.tmp')
  })

  it('distinguishes first use from missing index.json with existing snapshots on disk', async () => {
    const emptyParent = await makeTempDir()
    const freshDir = join(emptyParent, 'not-created-yet')
    const store = new SyncBackupStore<{ step: number }>(freshDir, 10)

    // Genuine first use (missing directory) returns empty list cleanly.
    expect(await store.listBackups()).toEqual([])

    const s1 = await store.createBackup({
      reason: 'first',
      domains: ['settings'],
      itemCount: 1,
      state: { step: 1 },
      now: 2001,
    })
    const s2 = await store.createBackup({
      reason: 'second',
      domains: ['settings'],
      itemCount: 2,
      state: { step: 2 },
      now: 2002,
    })

    // Removing index.json while snapshot files remain recovers earlier snapshots instead of starting empty.
    await rm(join(freshDir, 'index.json'))
    expect((await store.listBackups()).map((s) => s.id)).toEqual([s2.id, s1.id])

    const s3 = await store.createBackup({
      reason: 'third',
      domains: ['settings'],
      itemCount: 3,
      state: { step: 3 },
      now: 2003,
    })
    expect((await store.listBackups()).map((s) => s.id)).toEqual([s3.id, s2.id, s1.id])
  })

  it('preserves index.json and surfaces an error on transient non-ENOENT index read failure even if writes would succeed', async () => {
    const dir = await makeTempDir()
    const indexPath = join(dir, 'index.json')
    let failIndexReadOnce = false
    let writeAtomicCalls = 0

    const store = new SyncBackupStore<{ count: number }>(dir, 10, {
      readFile: async (path, encoding) => {
        if (path === indexPath && failIndexReadOnce) {
          failIndexReadOnce = false
          const err = new Error(
            `EACCES: permission denied, open '${path}'`,
          ) as NodeJS.ErrnoException
          err.code = 'EACCES'
          throw err
        }
        return readFile(path, encoding)
      },
      writeFileAtomic: async (path, data, mode) => {
        writeAtomicCalls += 1
        return writeFileAtomic(path, data, mode)
      },
    })

    const s1 = await store.createBackup({
      reason: 'pre-sync-1',
      domains: ['settings'],
      itemCount: 1,
      state: { count: 1 },
      now: 3001,
    })
    const s2 = await store.createBackup({
      reason: 'pre-sync-2',
      domains: ['settings'],
      itemCount: 2,
      state: { count: 2 },
      now: 3002,
    })
    const originalIndexRaw = await readFile(indexPath, 'utf8')
    const filesBefore = (await readdir(dir)).sort()
    writeAtomicCalls = 0

    // Transient non-ENOENT read error on createBackup must reject without writing a snapshot or replacing index.json.
    failIndexReadOnce = true
    await expectBackupIndexError(
      store.createBackup({
        reason: 'pre-sync-3',
        domains: ['settings'],
        itemCount: 3,
        state: { count: 3 },
        now: 3003,
      }),
      'sync_backup_index_unreadable',
    )
    expect(writeAtomicCalls).toBe(0)
    expect(await readFile(indexPath, 'utf8')).toBe(originalIndexRaw)
    expect((await readdir(dir)).sort()).toEqual(filesBefore)

    // Transient non-ENOENT read error on listBackups also surfaces an error instead of returning [].
    failIndexReadOnce = true
    await expectBackupIndexError(store.listBackups(), 'sync_backup_index_unreadable')

    // Once the transient I/O error clears, earlier snapshots are intact and new backups append cleanly.
    expect((await store.listBackups()).map((s) => s.id)).toEqual([s2.id, s1.id])
    const s3 = await store.createBackup({
      reason: 'pre-sync-3',
      domains: ['settings'],
      itemCount: 3,
      state: { count: 3 },
      now: 3003,
    })
    expect((await store.listBackups()).map((s) => s.id)).toEqual([s3.id, s2.id, s1.id])
  })

  it('rejects real filesystem non-ENOENT errors (EISDIR) and preserves earlier snapshots', async () => {
    const dir = await makeTempDir()
    const store = new SyncBackupStore<{ count: number }>(dir, 10)

    const s1 = await store.createBackup({
      reason: 'pre-sync-1',
      domains: ['settings'],
      itemCount: 1,
      state: { count: 1 },
      now: 4001,
    })
    const indexPath = join(dir, 'index.json')
    await rm(indexPath)
    await mkdir(indexPath)

    await expectBackupIndexError(store.listBackups(), 'sync_backup_index_unreadable')
    await expectBackupIndexError(
      store.createBackup({
        reason: 'pre-sync-2',
        domains: ['settings'],
        itemCount: 2,
        state: { count: 2 },
        now: 4002,
      }),
      'sync_backup_index_unreadable',
    )

    // Snapshot s1 stayed intact and no orphaned s2 file was created.
    expect((await store.readBackup(s1.id))?.state).toEqual({ count: 1 })
    expect((await readdir(dir)).sort()).toEqual(['index.json', `${s1.id}.json`].sort())
  })

  it('aborts recovery when an existing snapshot hits a non-ENOENT I/O error while rebuilding a corrupted index', async () => {
    const dir = await makeTempDir()
    let failSnapshotPath: string | null = null

    const store = new SyncBackupStore<{ count: number }>(dir, 10, {
      readFile: async (path, encoding) => {
        if (failSnapshotPath && path === failSnapshotPath) {
          const err = new Error(`EIO: i/o error, read '${path}'`) as NodeJS.ErrnoException
          err.code = 'EIO'
          throw err
        }
        return readFile(path, encoding)
      },
    })

    const s1 = await store.createBackup({
      reason: 'pre-sync-1',
      domains: ['settings'],
      itemCount: 1,
      state: { count: 1 },
      now: 5001,
    })
    const s2 = await store.createBackup({
      reason: 'pre-sync-2',
      domains: ['settings'],
      itemCount: 2,
      state: { count: 2 },
      now: 5002,
    })

    const indexPath = join(dir, 'index.json')
    await writeFileAtomic(indexPath, '{')
    failSnapshotPath = join(dir, `${s1.id}.json`)

    // Must not silently skip unreadable s1.json and overwrite index.json with only [s3, s2].
    await expectBackupIndexError(
      store.createBackup({
        reason: 'pre-sync-3',
        domains: ['settings'],
        itemCount: 3,
        state: { count: 3 },
        now: 5003,
      }),
      'sync_backup_index_unreadable',
    )
    expect(await readFile(indexPath, 'utf8')).toBe('{')

    // Once s1.json is readable again, recovery preserves both s1 and s2.
    failSnapshotPath = null
    const s3 = await store.createBackup({
      reason: 'pre-sync-3',
      domains: ['settings'],
      itemCount: 3,
      state: { count: 3 },
      now: 5003,
    })
    expect((await store.listBackups()).map((s) => s.id)).toEqual([s3.id, s2.id, s1.id])
  })

  it('preserves future-version index.json and surfaces an unsupported-version error', async () => {
    const dir = await makeTempDir()
    const store = new SyncBackupStore<{ count: number }>(dir, 10)
    const indexPath = join(dir, 'index.json')
    const futurePayload = JSON.stringify({ version: 2, snapshots: [] })
    await writeFileAtomic(indexPath, futurePayload)

    await expectBackupIndexError(store.listBackups(), 'sync_backup_index_unsupported_version')
    await expectBackupIndexError(
      store.createBackup({
        reason: 'pre-sync',
        domains: ['settings'],
        itemCount: 1,
        state: { count: 1 },
        now: 6001,
      }),
      'sync_backup_index_unsupported_version',
    )
    expect(await readFile(indexPath, 'utf8')).toBe(futurePayload)
  })

  it('rejects index as a snapshot id, rolls back orphan snapshots on index write failure, and serializes concurrent writes', async () => {
    const dir = await makeTempDir()
    const indexPath = join(dir, 'index.json')
    let failNextIndexWrite = false

    const store = new SyncBackupStore<{ count: number }>(dir, 10, {
      writeFileAtomic: async (path, data, mode) => {
        if (path === indexPath && failNextIndexWrite) {
          failNextIndexWrite = false
          const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException
          err.code = 'ENOSPC'
          throw err
        }
        return writeFileAtomic(path, data, mode)
      },
    })

    await expect(store.readBackup('index')).rejects.toThrow('Invalid backup snapshot id')
    await expect(store.readBackup('INDEX')).rejects.toThrow('Invalid backup snapshot id')

    const s1 = await store.createBackup({
      reason: 'base',
      domains: ['settings'],
      itemCount: 1,
      state: { count: 1 },
      now: 7001,
    })

    // Failed index write cleans up the just-written snapshot file and preserves s1.
    failNextIndexWrite = true
    await expect(
      store.createBackup({
        reason: 'enospc',
        domains: ['settings'],
        itemCount: 2,
        state: { count: 2 },
        now: 7002,
      }),
    ).rejects.toThrow('ENOSPC')
    expect((await readdir(dir)).sort()).toEqual(['index.json', `${s1.id}.json`])
    expect((await store.listBackups()).map((s) => s.id)).toEqual([s1.id])

    // Concurrent createBackup calls serialize so neither clobbers the other in index.json.
    const [s2, s3] = await Promise.all([
      store.createBackup({
        reason: 'concurrent-a',
        domains: ['settings'],
        itemCount: 2,
        state: { count: 2 },
        now: 7003,
      }),
      store.createBackup({
        reason: 'concurrent-b',
        domains: ['settings'],
        itemCount: 3,
        state: { count: 3 },
        now: 7004,
      }),
    ])
    expect((await store.listBackups()).map((s) => s.id)).toEqual([s3.id, s2.id, s1.id])
  })
})
