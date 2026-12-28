import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { snapshotSqliteDatabase, syncSqliteMirrorBack } from './sqlite-mirror'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-sqlite-mirror-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function createSummariesSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      raw_summary BLOB
    );
    CREATE INDEX idx_conversation_summaries_title ON conversation_summaries(title);
  `)
}

function integrityCheck(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown }
    return String(row.integrity_check)
  } finally {
    db.close()
  }
}

describe('snapshotSqliteDatabase and syncSqliteMirrorBack', () => {
  it('snapshots uncheckpointed WAL frames atomically without disturbing an active writer', async () => {
    const root = await tempDir()
    const source = path.join(root, 'source', 'conversation_summaries.db')
    const target = path.join(root, 'mirror', 'conversation_summaries.db')
    const baseline = path.join(root, 'baselines', 'conversation_summaries.db')
    await mkdir(path.dirname(source), { recursive: true })

    const writer = new DatabaseSync(source)
    try {
      createSummariesSchema(writer)
      writer
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s1', 'checkpointed', 3, new Uint8Array([1, 2, 3]))
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      // Leave s2 solely in the WAL file while the writer stays open.
      writer
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s2', 'wal-only', 9_007_199_254_740_993n, new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
      expect((await stat(`${source}-wal`)).size).toBeGreaterThan(0)

      const ok = await snapshotSqliteDatabase(source, target, baseline)
      expect(ok).toBe(true)

      for (const file of [target, baseline]) {
        expect(integrityCheck(file)).toBe('ok')
        await expect(stat(`${file}-wal`)).rejects.toMatchObject({ code: 'ENOENT' })
        const reader = new DatabaseSync(file, { readOnly: true, readBigInts: true })
        try {
          const rows = reader
            .prepare('SELECT * FROM conversation_summaries ORDER BY conversation_id')
            .all()
          expect(rows).toEqual([
            {
              conversation_id: 's1',
              title: 'checkpointed',
              step_count: 3n,
              raw_summary: new Uint8Array([1, 2, 3]),
            },
            {
              conversation_id: 's2',
              title: 'wal-only',
              step_count: 9_007_199_254_740_993n,
              raw_summary: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
            },
          ])
        } finally {
          reader.close()
        }
      }
    } finally {
      writer.close()
    }
  })

  it('merges only changed rows back into an active WAL database without overwriting concurrent official writes', async () => {
    const root = await tempDir()
    const source = path.join(root, 'source', 'conversation_summaries.db')
    const target = path.join(root, 'mirror', 'conversation_summaries.db')
    const baseline = path.join(root, 'baselines', 'conversation_summaries.db')
    await mkdir(path.dirname(source), { recursive: true })

    const official = new DatabaseSync(source)
    try {
      createSummariesSchema(official)
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s1', 'initial-1', 5, new Uint8Array([1]))
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s2', 'initial-2', 2, new Uint8Array([2]))
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s-del', 'to-delete', 1, null)

      expect(await snapshotSqliteDatabase(source, target, baseline)).toBe(true)

      // Official process concurrently modifies s1 and inserts s3, left uncheckpointed in WAL.
      official
        .prepare(
          'UPDATE conversation_summaries SET title = ?, step_count = ? WHERE conversation_id = ?',
        )
        .run('official-updated', 12, 's1')
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s3', 'official-new', 4, new Uint8Array([3]))

      // Provider process runs in WAL mode on its isolated target, updates s2, deletes s-del, adds s4.
      const provider = new DatabaseSync(target)
      try {
        provider.exec('PRAGMA journal_mode = WAL')
        provider
          .prepare(
            'UPDATE conversation_summaries SET title = ?, step_count = ? WHERE conversation_id = ?',
          )
          .run('provider-updated', 9, 's2')
        provider
          .prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?')
          .run('s-del')
        provider
          .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
          .run('s4', 'provider-new', 7, new Uint8Array([4, 5]))
        // Simulate uncheckpointed WAL crash by leaving provider open? Close cleanly first, then
        // test uncheckpointed WAL recovery separately below.
      } finally {
        provider.close()
      }

      await syncSqliteMirrorBack({ source, target, baseline })

      // Official connection sees both its own uncommitted-to-main WAL writes and the merged rows.
      const seenByOfficial = official
        .prepare(
          'SELECT conversation_id, title, step_count FROM conversation_summaries ORDER BY conversation_id',
        )
        .all()
      expect(seenByOfficial).toEqual([
        { conversation_id: 's1', title: 'official-updated', step_count: 12 },
        { conversation_id: 's2', title: 'provider-updated', step_count: 9 },
        { conversation_id: 's3', title: 'official-new', step_count: 4 },
        { conversation_id: 's4', title: 'provider-new', step_count: 7 },
      ])
    } finally {
      official.close()
    }

    expect(integrityCheck(source)).toBe('ok')
    const fresh = new DatabaseSync(source, { readOnly: true })
    try {
      const s4 = fresh
        .prepare('SELECT raw_summary FROM conversation_summaries WHERE conversation_id = ?')
        .get('s4') as { raw_summary: Uint8Array }
      expect(s4.raw_summary).toEqual(new Uint8Array([4, 5]))
    } finally {
      fresh.close()
    }
  })

  it('creates source on first run and recovers uncheckpointed WAL frames even without -shm', async () => {
    const root = await tempDir()
    const source = path.join(root, 'brand-new', 'antigravity-cli', 'conversation_summaries.db')
    const target = path.join(root, 'mirror', 'conversation_summaries.db')
    await mkdir(path.dirname(target), { recursive: true })

    expect(await snapshotSqliteDatabase(source, target)).toBe(false)

    // Write rows into target in WAL mode and simulate a crashed process leaving -wal without -shm.
    const raw = path.join(root, 'raw-target.db')
    const writer = new DatabaseSync(raw)
    try {
      createSummariesSchema(writer)
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      writer
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('first-run', 'hello', 1, new Uint8Array([9]))
      // Snapshot raw + raw-wal (omitting -shm) into target to simulate crash recovery.
      await writeFile(target, await readFile(raw))
      await writeFile(`${target}-wal`, await readFile(`${raw}-wal`))
      await unlink(`${target}-shm`).catch(() => {})
    } finally {
      writer.close()
    }

    await syncSqliteMirrorBack({ source, target, baseline: null })

    expect(integrityCheck(source)).toBe('ok')
    const verify = new DatabaseSync(source, { readOnly: true })
    try {
      expect(
        verify
          .prepare('SELECT conversation_id, title, step_count FROM conversation_summaries')
          .all(),
      ).toEqual([{ conversation_id: 'first-run', title: 'hello', step_count: 1 }])
      const indexes = verify
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
        .all()
      expect(indexes).toEqual([{ name: 'idx_conversation_summaries_title' }])
    } finally {
      verify.close()
    }
  })

  it('merges cleanly when source did not exist at start but was created concurrently before exit', async () => {
    const root = await tempDir()
    const source = path.join(root, 'source', 'conversation_summaries.db')
    const target = path.join(root, 'mirror', 'conversation_summaries.db')
    await mkdir(path.dirname(source), { recursive: true })
    await mkdir(path.dirname(target), { recursive: true })

    expect(await snapshotSqliteDatabase(source, target)).toBe(false)

    const official = new DatabaseSync(source)
    try {
      createSummariesSchema(official)
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('official-1', 'from-official', 2, null)
    } finally {
      official.close()
    }

    const provider = new DatabaseSync(target)
    try {
      createSummariesSchema(provider)
      provider
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('provider-1', 'from-provider', 3, null)
    } finally {
      provider.close()
    }

    await syncSqliteMirrorBack({ source, target, baseline: null })

    expect(integrityCheck(source)).toBe('ok')
    const verify = new DatabaseSync(source, { readOnly: true })
    try {
      expect(
        verify
          .prepare(
            'SELECT conversation_id, title FROM conversation_summaries ORDER BY conversation_id',
          )
          .all(),
      ).toEqual([
        { conversation_id: 'official-1', title: 'from-official' },
        { conversation_id: 'provider-1', title: 'from-provider' },
      ])
    } finally {
      verify.close()
    }
  })

  it('handles composite primary keys, keyless tables, and non-SQLite source files safely', async () => {
    const root = await tempDir()
    const source = path.join(root, 'source', 'db.sqlite')
    const target = path.join(root, 'mirror', 'db.sqlite')
    const baseline = path.join(root, 'baselines', 'db.sqlite')
    await mkdir(path.dirname(source), { recursive: true })

    const db = new DatabaseSync(source)
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE conversation_parents (
          conversation_id TEXT NOT NULL,
          parent_id TEXT NOT NULL,
          PRIMARY KEY (conversation_id, parent_id)
        );
        CREATE TABLE notes (tag TEXT, value TEXT);
        INSERT INTO conversation_parents VALUES ('c1', 'p1');
        INSERT INTO notes VALUES ('a', '1'), ('b', NULL);
      `)
    } finally {
      db.close()
    }

    expect(await snapshotSqliteDatabase(source, target, baseline)).toBe(true)

    const official = new DatabaseSync(source)
    try {
      official.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run('c-off', 'p1')
      official.prepare('INSERT INTO notes VALUES (?, ?)').run('off', '9')
    } finally {
      official.close()
    }

    const provider = new DatabaseSync(target)
    try {
      provider.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run('c-prov', 'p1')
      provider.prepare('DELETE FROM notes WHERE tag = ?').run('b')
      provider.prepare('INSERT INTO notes VALUES (?, ?)').run('prov', '2')
    } finally {
      provider.close()
    }

    await syncSqliteMirrorBack({ source, target, baseline })

    const verify = new DatabaseSync(source, { readOnly: true })
    try {
      expect(
        verify
          .prepare(
            'SELECT conversation_id, parent_id FROM conversation_parents ORDER BY conversation_id',
          )
          .all(),
      ).toEqual([
        { conversation_id: 'c-off', parent_id: 'p1' },
        { conversation_id: 'c-prov', parent_id: 'p1' },
        { conversation_id: 'c1', parent_id: 'p1' },
      ])
      expect(verify.prepare('SELECT tag, value FROM notes ORDER BY tag').all()).toEqual([
        { tag: 'a', value: '1' },
        { tag: 'off', value: '9' },
        { tag: 'prov', value: '2' },
      ])
    } finally {
      verify.close()
    }

    // Non-SQLite file in source is skipped safely without throwing or overwriting.
    const fakeSource = path.join(root, 'fake.db')
    const fakeTarget = path.join(root, 'fake-target.db')
    await writeFile(fakeSource, 'not-a-sqlite-db')
    expect(await snapshotSqliteDatabase(fakeSource, fakeTarget)).toBe(false)
    expect(await readFile(fakeSource, 'utf8')).toBe('not-a-sqlite-db')
  })

  it('merges column-level edits on the same primary key without reverting concurrent source edits (#12440)', async () => {
    const root = await tempDir()
    const source = path.join(root, 'source', 'conversation_summaries.db')
    const target = path.join(root, 'mirror', 'conversation_summaries.db')
    const baseline = path.join(root, 'baselines', 'conversation_summaries.db')
    await mkdir(path.dirname(source), { recursive: true })

    const official = new DatabaseSync(source)
    try {
      createSummariesSchema(official)
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s1', 'initial', 5, new Uint8Array([1, 2]))
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s2', 'other', 2, new Uint8Array([3, 4]))
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s3', 'deleted-in-source', 1, null)

      expect(await snapshotSqliteDatabase(source, target, baseline)).toBe(true)

      // Source updates s1.title and s1.raw_summary, and concurrently deletes s3.
      official
        .prepare(
          'UPDATE conversation_summaries SET title = ?, raw_summary = ? WHERE conversation_id = ?',
        )
        .run('new-title', new Uint8Array([9, 9]), 's1')
      official.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run('s3')

      // Mirror updates only s1.step_count, modifies s3.step_count, and inserts brand-new s4.
      const provider = new DatabaseSync(target)
      try {
        provider.exec('PRAGMA journal_mode = WAL')
        provider
          .prepare('UPDATE conversation_summaries SET step_count = ? WHERE conversation_id = ?')
          .run(9, 's1')
        provider
          .prepare('UPDATE conversation_summaries SET step_count = ? WHERE conversation_id = ?')
          .run(4, 's3')
        provider
          .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
          .run('s4', 'mirror-new', 7, new Uint8Array([7]))
      } finally {
        provider.close()
      }

      await syncSqliteMirrorBack({ source, target, baseline })

      const rows = official
        .prepare(
          'SELECT conversation_id, title, step_count, raw_summary FROM conversation_summaries ORDER BY conversation_id',
        )
        .all()
      expect(rows).toEqual([
        {
          conversation_id: 's1',
          title: 'new-title',
          step_count: 9,
          raw_summary: new Uint8Array([9, 9]),
        },
        {
          conversation_id: 's2',
          title: 'other',
          step_count: 2,
          raw_summary: new Uint8Array([3, 4]),
        },
        {
          conversation_id: 's3',
          title: 'deleted-in-source',
          step_count: 4,
          raw_summary: null,
        },
        {
          conversation_id: 's4',
          title: 'mirror-new',
          step_count: 7,
          raw_summary: new Uint8Array([7]),
        },
      ])
    } finally {
      official.close()
    }
    expect(integrityCheck(source)).toBe('ok')
  })

  it('preserves concurrent source column edits during WAL crash recovery without -shm (#12440)', async () => {
    const root = await tempDir()
    const source = path.join(root, 'source', 'conversation_summaries.db')
    const target = path.join(root, 'mirror', 'conversation_summaries.db')
    const baseline = path.join(root, 'baselines', 'conversation_summaries.db')
    const scratch = path.join(root, 'scratch.db')
    await mkdir(path.dirname(source), { recursive: true })

    const official = new DatabaseSync(source)
    try {
      createSummariesSchema(official)
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s1', 'initial', 5, null)
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run('s2', 'other', 2, null)

      expect(await snapshotSqliteDatabase(source, target, baseline)).toBe(true)

      // Source concurrently updates s1.title.
      official
        .prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?')
        .run('new-title', 's1')

      // Simulate crashed mirror process with uncheckpointed WAL updating only s1.step_count.
      await writeFile(scratch, await readFile(target))
      const crashed = new DatabaseSync(scratch)
      try {
        crashed.exec('PRAGMA journal_mode = WAL')
        crashed.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        crashed
          .prepare('UPDATE conversation_summaries SET step_count = ? WHERE conversation_id = ?')
          .run(9, 's1')
        await writeFile(target, await readFile(scratch))
        await writeFile(`${target}-wal`, await readFile(`${scratch}-wal`))
        await unlink(`${target}-shm`).catch(() => {})
      } finally {
        crashed.close()
      }

      await syncSqliteMirrorBack({ source, target, baseline })

      expect(
        official
          .prepare(
            'SELECT conversation_id, title, step_count FROM conversation_summaries ORDER BY conversation_id',
          )
          .all(),
      ).toEqual([
        { conversation_id: 's1', title: 'new-title', step_count: 9 },
        { conversation_id: 's2', title: 'other', step_count: 2 },
      ])
    } finally {
      official.close()
    }
    expect(integrityCheck(source)).toBe('ok')
  })
})
