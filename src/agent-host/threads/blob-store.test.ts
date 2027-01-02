import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  blobFilePath,
  blobHash,
  blobsDirForDb,
  hasExternalBlobFile,
  readExternalBlobFile,
  sweepExternalBlobs,
  ThreadBlobStore,
  writeExternalBlobFile,
} from './blob-store'
import { schemaAt, SCHEMA_VERSION } from './schema'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix = 'kettu-blob-store-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function createV20Db(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  db.exec(`BEGIN; ${schemaAt(SCHEMA_VERSION)} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`)
  return db
}

function insertThreadRow(db: DatabaseSync, sessionId: string): void {
  db.prepare(
    `INSERT INTO threads (session_id, agent_id, acp_session_id, session_json, next_pos, updated_at)
     VALUES (?, 'fake-agent', ?, '{}', 0, 1)`,
  ).run(sessionId, `acp-${sessionId}`)
}

describe('blob-store', () => {
  it('writes atomically under <blobsDir>/<h0h1>/<hash>, verifies SHA-256, and deduplicates identical content', () => {
    const root = tempDir()
    const blobsDir = path.join(root, 'blobs')
    const data = new Uint8Array(Buffer.from('externalized-screenshot-bytes'.repeat(200)))
    const hash = blobHash(data)

    expect(writeExternalBlobFile(blobsDir, hash, data)).toBe(true)
    const file = blobFilePath(blobsDir, hash)
    expect(file).toBe(path.join(blobsDir, hash.slice(0, 2), hash))
    expect(existsSync(file)).toBe(true)
    expect(hasExternalBlobFile(blobsDir, hash, data.byteLength)).toBe(true)
    expect(readExternalBlobFile(blobsDir, hash, { expectedSize: data.byteLength })).toEqual(data)

    // Second write of identical content deduplicates without rewriting.
    expect(writeExternalBlobFile(blobsDir, hash, data)).toBe(false)
    expect(readdirSync(path.dirname(file))).toEqual([hash])
  })

  it('rejects mismatched hashes and temp-file corruption without publishing partial targets or leaving temp files', () => {
    const root = tempDir()
    const blobsDir = path.join(root, 'blobs')
    const data = new Uint8Array([10, 20, 30, 40, 50])
    const hash = blobHash(data)
    const wrongHash = 'f'.repeat(64)

    expect(() => writeExternalBlobFile(blobsDir, wrongHash, data)).toThrow(/SHA-256 mismatch/)
    expect(existsSync(blobsDir)).toBe(false)

    expect(() =>
      writeExternalBlobFile(blobsDir, hash, data, {
        afterTempWrite: (tempPath) => {
          writeFileSync(tempPath, new Uint8Array([99, 99, 99, 99, 99]))
        },
      }),
    ).toThrow(/temp verification failed/)

    const shardDir = path.join(blobsDir, hash.slice(0, 2))
    expect(existsSync(blobFilePath(blobsDir, hash))).toBe(false)
    expect(readdirSync(shardDir)).toEqual([])
  })

  it('detects on-disk corruption on read and self-heals on rewrite', () => {
    const root = tempDir()
    const blobsDir = path.join(root, 'blobs')
    const data = new Uint8Array(Buffer.from('authentic-media-payload-1234567890'))
    const hash = blobHash(data)

    writeExternalBlobFile(blobsDir, hash, data)
    const target = blobFilePath(blobsDir, hash)

    // Same-length bit flip on disk must be caught by read hash verification.
    const corrupted = new Uint8Array(data)
    corrupted[0] = corrupted[0]! ^ 0xff
    writeFileSync(target, corrupted)
    expect(readExternalBlobFile(blobsDir, hash, { expectedSize: data.byteLength })).toBeNull()

    // Rewriting valid bytes self-heals the target atomically.
    expect(writeExternalBlobFile(blobsDir, hash, data)).toBe(true)
    expect(readExternalBlobFile(blobsDir, hash, { expectedSize: data.byteLength })).toEqual(data)
  })

  it('deduplicates across sessions and removes files only when refcount reaches zero, surviving concurrent writes', () => {
    const root = tempDir()
    const dbFile = path.join(root, 'threads.db')
    const blobsDir = blobsDirForDb(dbFile)
    const db1 = createV20Db(dbFile)
    const db2 = new DatabaseSync(dbFile)
    db2.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')

    try {
      const store1 = new ThreadBlobStore(db1, blobsDir, () => {})
      const store2 = new ThreadBlobStore(db2, blobsDir, () => {})
      const bytes = new Uint8Array(Buffer.from('shared-png-bytes'.repeat(500)))
      const hash = blobHash(bytes)

      insertThreadRow(db1, 's1')
      insertThreadRow(db1, 's2')
      insertThreadRow(db1, 's3')

      store1.put('s1', { hash, mime: 'image/png', data: bytes }, true)
      store1.put('s2', { hash, mime: 'image/png', data: bytes }, true)

      const target = blobFilePath(blobsDir, hash)
      expect(existsSync(target)).toBe(true)
      expect(store1.has('s1', hash)).toBe(true)
      expect(store1.has('s2', hash)).toBe(true)
      expect(store1.get('s2', hash)).toEqual({ hash, mime: 'image/png', data: bytes })

      // Removing s1 leaves s2's reference intact so the external file must remain.
      const orphans1 = new Set<string>()
      store1.deleteSessionRef('s1', hash, orphans1)
      expect(store1.pruneUnreferencedFiles(db1, orphans1)).toBe(0)
      expect(existsSync(target)).toBe(true)
      expect(store1.has('s1', hash)).toBe(false)
      expect(store1.has('s2', hash)).toBe(true)

      // Simulate a concurrent write race:
      // Conn 1 deletes s2 (the last ref) and commits, then BEFORE Conn 1 prunes the disk file,
      // Conn 2 inserts s3 referencing the same hash. Conn 1's prune must re-check under
      // BEGIN IMMEDIATE and keep the file alive.
      const orphans2 = new Set<string>()
      db1.exec('BEGIN IMMEDIATE')
      store1.deleteSessionRef('s2', hash, orphans2)
      db1.exec('COMMIT')

      db2.exec('BEGIN IMMEDIATE')
      store2.put('s3', { hash, mime: 'image/png', data: bytes }, true)
      db2.exec('COMMIT')

      expect(store1.pruneUnreferencedFiles(db1, orphans2)).toBe(0)
      expect(existsSync(target)).toBe(true)
      expect(store2.get('s3', hash)).toEqual({ hash, mime: 'image/png', data: bytes })

      // Deleting the final reference s3 with no concurrent writer removes the file and empty shard dir.
      const orphans3 = new Set<string>()
      db1.exec('BEGIN IMMEDIATE')
      store1.deleteSessionRef('s3', hash, orphans3)
      db1.exec('COMMIT')
      expect(store1.pruneUnreferencedFiles(db1, orphans3)).toBe(1)
      expect(existsSync(target)).toBe(false)
      expect(existsSync(path.dirname(target))).toBe(false)
    } finally {
      db2.close()
      db1.close()
    }
  })

  it('falls back seamlessly from missing or corrupt external blob to legacy blobs table', () => {
    const root = tempDir()
    const dbFile = path.join(root, 'threads.db')
    const blobsDir = blobsDirForDb(dbFile)
    const db = createV20Db(dbFile)
    const warnings: string[] = []
    try {
      const store = new ThreadBlobStore(db, blobsDir, (level, msg) => {
        if (level === 'warn') warnings.push(msg)
      })
      const bytes = new Uint8Array([1, 2, 3, 4, 5, 6])
      const hash = blobHash(bytes)
      insertThreadRow(db, 's1')

      // Store in both legacy table and external store, then delete external file.
      store.put('s1', { hash, mime: 'image/png', data: bytes }, false)
      store.put('s1', { hash, mime: 'image/png', data: bytes }, true)
      rmSync(blobFilePath(blobsDir, hash))

      expect(store.has('s1', hash)).toBe(true)
      expect(store.get('s1', hash)).toEqual({ hash, mime: 'image/png', data: bytes })
      expect(warnings.some((w) => w.includes(hash))).toBe(true)
    } finally {
      db.close()
    }
  })

  it('keeps media in the database when its file cannot be written', () => {
    const root = tempDir()
    const dbFile = path.join(root, 'threads.db')
    const db = createV20Db(dbFile)
    const warnings: string[] = []
    try {
      // A file where the folder belongs.
      writeFileSync(blobsDirForDb(dbFile), '')
      const store = new ThreadBlobStore(db, blobsDirForDb(dbFile), (_, msg) => warnings.push(msg))
      const bytes = new Uint8Array([7, 8, 9])
      const hash = blobHash(bytes)
      insertThreadRow(db, 's1')
      store.put('s1', { hash, mime: 'image/png', data: bytes }, true)
      expect(store.get('s1', hash)).toEqual({ hash, mime: 'image/png', data: bytes })
      expect(warnings).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('sweeps orphaned files and stale temp files while preserving active temp files, referenced blobs, and symlinks', () => {
    const root = tempDir()
    const blobsDir = path.join(root, 'blobs')
    const keptBytes = new Uint8Array(Buffer.from('kept-blob'))
    const orphanBytes = new Uint8Array(Buffer.from('orphan-blob'))
    const keptHash = blobHash(keptBytes)
    const orphanHash = blobHash(orphanBytes)

    writeExternalBlobFile(blobsDir, keptHash, keptBytes)
    writeExternalBlobFile(blobsDir, orphanHash, orphanBytes)

    const keptShard = path.join(blobsDir, keptHash.slice(0, 2))
    const staleTemp = path.join(keptShard, `.${keptHash}.123.deadbeef.tmp`)
    const freshTemp = path.join(keptShard, `.${keptHash}.123.cafebabe.tmp`)
    const unrelated = path.join(keptShard, 'README.txt')
    const outsideTarget = path.join(root, 'outside.txt')
    const symlinkHash = `${keptHash.slice(0, 2)}${'0'.repeat(62)}`
    const symlinkPath = path.join(keptShard, symlinkHash)

    writeFileSync(staleTemp, 'stale')
    writeFileSync(freshTemp, 'fresh')
    writeFileSync(unrelated, 'keep-me')
    writeFileSync(outsideTarget, 'outside')
    symlinkSync(outsideTarget, symlinkPath)

    const nowMs = 1_700_000_000_000
    utimesSync(staleTemp, new Date(nowMs - 120_000), new Date(nowMs - 120_000))
    utimesSync(freshTemp, new Date(nowMs - 5_000), new Date(nowMs - 5_000))

    // Also ensure missing directory is handled with zero errors.
    expect(sweepExternalBlobs(path.join(root, 'missing-dir'), new Set())).toEqual({
      removedBlobs: 0,
      removedTemps: 0,
      keptBlobs: 0,
    })

    const result = sweepExternalBlobs(blobsDir, new Set([keptHash]), {
      minTempAgeMs: 60_000,
      now: () => nowMs,
    })
    expect(result).toEqual({ removedBlobs: 1, removedTemps: 1, keptBlobs: 0 })
    expect(existsSync(blobFilePath(blobsDir, keptHash))).toBe(true)
    expect(existsSync(blobFilePath(blobsDir, orphanHash))).toBe(false)
    expect(existsSync(staleTemp)).toBe(false)
    expect(existsSync(freshTemp)).toBe(true)
    expect(existsSync(unrelated)).toBe(true)
    expect(existsSync(outsideTarget)).toBe(true)
    expect(readFileSync(outsideTarget, 'utf8')).toBe('outside')

    // Far more files than a crash leaves belong to another database, so they stay.
    for (let i = 0; i < 101; i++) {
      const data = Buffer.from(`another database's ${i}`)
      writeExternalBlobFile(blobsDir, blobHash(data), data)
    }
    expect(sweepExternalBlobs(blobsDir, new Set([keptHash]))).toMatchObject({
      removedBlobs: 0,
      keptBlobs: 101,
    })

    // Reject path traversal hashes on blobFilePath.
    expect(() => blobFilePath(blobsDir, '../etc/passwd')).toThrow(/Invalid blob hash/)
    expect(hasExternalBlobFile(blobsDir, '../etc/passwd')).toBe(false)
    mkdirSync(path.join(blobsDir, 'zz'), { recursive: true })
    expect(readExternalBlobFile(blobsDir, 'not-a-hash')).toBeNull()
  })
})
