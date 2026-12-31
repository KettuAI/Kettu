// External content-addressed media store (`<stateDir>/blobs/<h0h1>/<hash>`) with global
// cross-session deduplication, atomic SHA-256 verified writes, reference-counted cleanup via
// `blob_refs`, and seamless fallback to the legacy SQLite `blobs` table.

import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { isDiskFullError } from '../disk-full'
import type { StoredBlob } from './model'

const BLOB_HASH_RE = /^[0-9a-f]{64}$/
const BLOB_SUBDIR_RE = /^[0-9a-f]{2}$/
const BLOB_TEMP_RE = /^\.[0-9a-f]{64}\.\d+\.[0-9a-f]+\.tmp$/
const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY'])
const DEFAULT_TEMP_SWEEP_AGE_MS = 60_000
/** Up to this many unreferenced files are removed however few the database references. */
const MAX_LONE_ORPHANS = 100
const pause = new Int32Array(new SharedArrayBuffer(4))

export type BlobStoreLog = (level: 'info' | 'warn' | 'error', message: string) => void

export interface WriteExternalBlobOptions {
  /** Test-only hook invoked after writing and closing the temp file, before SHA-256 verification. */
  afterTempWrite?: (tempPath: string) => void
}

export interface ReadExternalBlobOptions {
  /** Expected file size from `blob_refs.size`; rejects truncated or altered files. */
  expectedSize?: number
  /** Recompute SHA-256 on read to catch silent on-disk corruption. Defaults to true. */
  verifyHash?: boolean
}

export interface SweepExternalBlobsOptions {
  /** Minimum age in ms before a leftover `.tmp` file is removed. Defaults to 60_000 ms. */
  minTempAgeMs?: number
  now?: () => number
}

export interface SweepExternalBlobsResult {
  removedBlobs: number
  removedTemps: number
  /** Unreferenced files left alone because there were too many to be a crash's. */
  keptBlobs: number
}

export interface KeptBlobRef {
  hash: string
  mime: string
  size: number
}

export interface ReplaceBlobSnapshot {
  priorExternalHashes: string[]
  keptLegacy: StoredBlob[]
  keptExternal: KeptBlobRef[]
}

export function isValidBlobHash(hash: string): boolean {
  return BLOB_HASH_RE.test(hash)
}

export function blobHash(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Default external blob directory beside `threads.db` (`<userData>/state/blobs`). */
export function blobsDirForDb(dbFile: string): string {
  return path.join(path.dirname(dbFile), 'blobs')
}

/** Resolves `<blobsDir>/<hash[0..1]>/<hash>` after validating that `hash` is 64 lowercase hex. */
export function blobFilePath(blobsDir: string, hash: string): string {
  if (!isValidBlobHash(hash)) throw new Error(`Invalid blob hash: ${hash}`)
  return path.join(blobsDir, hash.slice(0, 2), hash)
}

function renameWithRetry(from: string, to: string): void {
  // On Windows a scanner or indexer can briefly hold a newly written file open.
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 4 || !RETRYABLE_RENAME.has(code)) throw error
      Atomics.wait(pause, 0, 0, 50 * (attempt + 1))
    }
  }
}

function removeDirIfEmpty(dir: string): void {
  try {
    rmdirSync(dir)
  } catch {
    // Non-empty, missing, or busy; leave intact.
  }
}

/** Checks whether the external blob file exists as a regular non-symlink file of expected size. */
export function hasExternalBlobFile(
  blobsDir: string,
  hash: string,
  expectedSize?: number,
): boolean {
  if (!isValidBlobHash(hash)) return false
  const file = blobFilePath(blobsDir, hash)
  let st
  try {
    st = lstatSync(file, { throwIfNoEntry: false })
  } catch {
    return false
  }
  if (!st || st.isSymbolicLink() || !st.isFile()) return false
  if (expectedSize !== undefined && st.size !== expectedSize) return false
  return true
}

/**
 * Reads an external blob file if it exists as a regular non-symlink file and passes size and
 * SHA-256 verification. Returns null on missing, unreadable, or corrupt files.
 */
export function readExternalBlobFile(
  blobsDir: string,
  hash: string,
  options: ReadExternalBlobOptions = {},
): Uint8Array | null {
  if (!isValidBlobHash(hash)) return null
  const file = blobFilePath(blobsDir, hash)
  let st
  try {
    st = lstatSync(file, { throwIfNoEntry: false })
  } catch {
    return null
  }
  if (!st || st.isSymbolicLink() || !st.isFile()) return null
  if (options.expectedSize !== undefined && st.size !== options.expectedSize) return null
  let buf: Buffer
  try {
    buf = readFileSync(file)
  } catch {
    return null
  }
  if (options.expectedSize !== undefined && buf.byteLength !== options.expectedSize) return null
  if (options.verifyHash !== false && blobHash(buf) !== hash) return null
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

/**
 * Atomically writes `data` to `<blobsDir>/<h0h1>/<hash>`:
 * 1. Verifies `sha256(data) === hash`.
 * 2. Skips writing if an intact regular file with matching size and hash already exists (dedup).
 * 3. Writes and fsyncs a unique temp file in the same shard directory.
 * 4. Re-reads the temp file and verifies its on-disk SHA-256 equals `hash`.
 * 5. Atomically renames the temp file into the target path.
 *
 * Returns true when a file was written (or repaired), false when deduplicated against an existing
 * valid file on disk.
 */
export function writeExternalBlobFile(
  blobsDir: string,
  hash: string,
  data: Uint8Array,
  options?: WriteExternalBlobOptions,
): boolean {
  if (!isValidBlobHash(hash)) throw new Error(`Invalid blob hash: ${hash}`)
  const computed = blobHash(data)
  if (computed !== hash) {
    throw new Error(`Blob SHA-256 mismatch: expected ${hash}, got ${computed}`)
  }

  const target = blobFilePath(blobsDir, hash)
  const existing = lstatSync(target, { throwIfNoEntry: false })
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to write external blob over non-regular path: ${target}`)
    }
    if (existing.size === data.byteLength) {
      try {
        if (blobHash(readFileSync(target)) === hash) return false
      } catch {
        // Fall through and atomically replace unreadable copy.
      }
    }
  }

  const dir = path.dirname(target)
  mkdirSync(dir, { recursive: true })
  const temp = path.join(dir, `.${hash}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    const fd = openSync(temp, 'wx')
    try {
      writeFileSync(fd, data)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    options?.afterTempWrite?.(temp)
    const verified = blobHash(readFileSync(temp))
    if (verified !== hash) {
      throw new Error(`External blob temp verification failed for ${hash}: got ${verified}`)
    }
    renameWithRetry(temp, target)
    return true
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

/** Removes one regular non-symlink external blob file and prunes its shard folder if empty. */
export function removeExternalBlobFile(blobsDir: string, hash: string): boolean {
  if (!isValidBlobHash(hash)) return false
  const target = blobFilePath(blobsDir, hash)
  let st
  try {
    st = lstatSync(target, { throwIfNoEntry: false })
  } catch {
    return false
  }
  if (!st || st.isSymbolicLink() || !st.isFile()) return false
  try {
    rmSync(target, { force: true })
    removeDirIfEmpty(path.dirname(target))
    return true
  } catch {
    // On Windows a concurrent reader may hold the file briefly; leave for later sweep.
    return false
  }
}

/** Moves the entire external blobs directory aside during corrupt-database recovery. */
export function moveBlobsDir(dir: string, target: string): boolean {
  if (!existsSync(dir)) return false
  renameWithRetry(dir, target)
  return true
}

/**
 * Safely sweeps unreferenced blob files and aged leftover `.tmp` files under `blobsDir`.
 * Never follows symlinks, never removes files whose hash is in `referencedHashes`, and leaves
 * recent `.tmp` files (younger than `minTempAgeMs`) and unrelated files untouched. A crash leaves
 * a few files without a row; when most have none, the database is likely another one than they
 * belong to, such as a restored copy, and they all stay.
 */
export function sweepExternalBlobs(
  blobsDir: string,
  referencedHashes: ReadonlySet<string>,
  options: SweepExternalBlobsOptions = {},
): SweepExternalBlobsResult {
  const minTempAgeMs = options.minTempAgeMs ?? DEFAULT_TEMP_SWEEP_AGE_MS
  const now = options.now ?? Date.now
  let subdirs
  try {
    subdirs = readdirSync(blobsDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { removedBlobs: 0, removedTemps: 0, keptBlobs: 0 }
    }
    throw error
  }

  let removedBlobs = 0
  let removedTemps = 0
  const orphans: string[] = []
  const shards: string[] = []
  const currentNow = now()

  for (const subdir of subdirs) {
    if (!subdir.isDirectory() || subdir.isSymbolicLink() || !BLOB_SUBDIR_RE.test(subdir.name)) {
      continue
    }
    const shardDir = path.join(blobsDir, subdir.name)
    let entries
    try {
      entries = readdirSync(shardDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue
      const full = path.join(shardDir, entry.name)
      if (BLOB_HASH_RE.test(entry.name)) {
        if (entry.name.startsWith(subdir.name) && !referencedHashes.has(entry.name)) {
          orphans.push(full)
        }
        continue
      }
      if (BLOB_TEMP_RE.test(entry.name)) {
        const st = lstatSync(full, { throwIfNoEntry: false })
        if (!st || st.isSymbolicLink() || !st.isFile()) continue
        if (currentNow - st.mtimeMs < minTempAgeMs) continue
        try {
          rmSync(full, { force: true })
          removedTemps++
        } catch {
          // Leave busy temp files untouched.
        }
      }
    }
    shards.push(shardDir)
  }

  const keptBlobs = orphans.length > Math.max(MAX_LONE_ORPHANS, referencedHashes.size)
  for (const file of keptBlobs ? [] : orphans) {
    try {
      rmSync(file, { force: true })
      removedBlobs++
    } catch {
      // Leave busy files for the next pass.
    }
  }
  for (const shard of shards) removeDirIfEmpty(shard)
  return { removedBlobs, removedTemps, keptBlobs: keptBlobs ? orphans.length : 0 }
}

interface BlobSql {
  insertLegacyBlob: StatementSync
  getLegacyBlob: StatementSync
  hasLegacyBlob: StatementSync
  deleteLegacyBlob: StatementSync
  insertBlobRef: StatementSync
  getBlobRef: StatementSync
  sessionBlobRefHashes: StatementSync
  deleteBlobRef: StatementSync
  hasAnyBlobRef: StatementSync
  allBlobRefHashes: StatementSync
}

function prepareBlobSql(db: DatabaseSync): BlobSql {
  const sql = (text: string): StatementSync => db.prepare(text)
  return {
    insertLegacyBlob: sql(
      'INSERT OR IGNORE INTO blobs (session_id, hash, mime, data) VALUES (?, ?, ?, ?)',
    ),
    getLegacyBlob: sql('SELECT mime, data FROM blobs WHERE session_id = ? AND hash = ?'),
    hasLegacyBlob: sql('SELECT 1 AS found FROM blobs WHERE session_id = ? AND hash = ?'),
    deleteLegacyBlob: sql('DELETE FROM blobs WHERE session_id = ? AND hash = ?'),
    insertBlobRef: sql(
      'INSERT OR IGNORE INTO blob_refs (session_id, hash, mime, size) VALUES (?, ?, ?, ?)',
    ),
    getBlobRef: sql('SELECT mime, size FROM blob_refs WHERE session_id = ? AND hash = ?'),
    sessionBlobRefHashes: sql('SELECT hash FROM blob_refs WHERE session_id = ?'),
    deleteBlobRef: sql('DELETE FROM blob_refs WHERE session_id = ? AND hash = ?'),
    hasAnyBlobRef: sql('SELECT 1 AS found FROM blob_refs WHERE hash = ? LIMIT 1'),
    allBlobRefHashes: sql('SELECT DISTINCT hash FROM blob_refs'),
  }
}

/**
 * Dual-source blob access layer bound to one open `threads.db` connection:
 * - Reads check `blob_refs` + `<blobsDir>/<h0h1>/<hash>` first and fall back to legacy `blobs`.
 * - Writes go to external `state/blobs/` + `blob_refs`, or to legacy `blobs` when asked to.
 * - Deletions acquire a `BEGIN IMMEDIATE` write lock after commit to verify zero remaining
 *   references in `blob_refs_by_hash` before unlinking any external file, preventing races against
 *   concurrent writers adding a reference to the same hash.
 */
export class ThreadBlobStore {
  private readonly sql: BlobSql

  constructor(
    db: DatabaseSync,
    readonly blobsDir: string | null,
    private readonly log: BlobStoreLog,
  ) {
    this.sql = prepareBlobSql(db)
  }

  has(sessionId: string, hash: string): boolean {
    const ref = this.sql.getBlobRef.get(sessionId, hash)
    if (ref && this.blobsDir && hasExternalBlobFile(this.blobsDir, hash, Number(ref.size))) {
      return true
    }
    return this.sql.hasLegacyBlob.get(sessionId, hash) !== undefined
  }

  get(sessionId: string, hash: string): StoredBlob | null {
    const ref = this.sql.getBlobRef.get(sessionId, hash)
    if (ref && this.blobsDir) {
      const data = readExternalBlobFile(this.blobsDir, hash, { expectedSize: Number(ref.size) })
      if (data !== null) {
        return { hash, mime: String(ref.mime), data }
      }
      this.log('warn', `External media ${hash} of session ${sessionId} is missing or unreadable`)
    }
    const legacy = this.sql.getLegacyBlob.get(sessionId, hash)
    return legacy ? { hash, mime: String(legacy.mime), data: legacy.data as Uint8Array } : null
  }

  /**
   * Stores one blob for `sessionId`. When `external` is true and `blobsDir` is set, writes the
   * external file first (temp -> SHA-256 verify -> atomic rename) and then inserts into `blob_refs`.
   * Records newly created disk hashes in `createdExternal` so rolled-back transactions can clean up.
   * A file that cannot be written goes into the database instead, unless the disk is full.
   */
  put(sessionId: string, blob: StoredBlob, external: boolean, createdExternal?: Set<string>): void {
    if (external && this.blobsDir) {
      try {
        const wrote = writeExternalBlobFile(this.blobsDir, blob.hash, blob.data)
        if (wrote) createdExternal?.add(blob.hash)
        this.sql.insertBlobRef.run(sessionId, blob.hash, blob.mime, blob.data.byteLength)
        return
      } catch (error) {
        if (isDiskFullError(error)) throw error
        // The conversation counts more than where its image is kept.
        this.log('warn', `Keeping media in the database: ${(error as Error).message}`)
      }
    }
    this.sql.insertLegacyBlob.run(sessionId, blob.hash, blob.mime, blob.data)
  }

  /** Snapshots kept legacy and external blobs for a session before a `replace: true` rewrite. */
  snapshotForReplace(sessionId: string, keepHashes: Iterable<string>): ReplaceBlobSnapshot {
    const priorExternalHashes = this.sql.sessionBlobRefHashes
      .all(sessionId)
      .map((row) => String(row.hash))
    const keptLegacy: StoredBlob[] = []
    const keptExternal: KeptBlobRef[] = []
    for (const hash of keepHashes) {
      const ref = this.sql.getBlobRef.get(sessionId, hash)
      if (ref && this.blobsDir && hasExternalBlobFile(this.blobsDir, hash, Number(ref.size))) {
        keptExternal.push({ hash, mime: String(ref.mime), size: Number(ref.size) })
        continue
      }
      const legacy = this.sql.getLegacyBlob.get(sessionId, hash)
      if (legacy) {
        keptLegacy.push({ hash, mime: String(legacy.mime), data: legacy.data as Uint8Array })
      }
    }
    return { priorExternalHashes, keptLegacy, keptExternal }
  }

  /** Re-inserts snapshotted legacy and external blob rows after `deleteThread` + `upsertThread`. */
  restoreAfterReplace(
    sessionId: string,
    snapshot: Pick<ReplaceBlobSnapshot, 'keptLegacy' | 'keptExternal'>,
  ): void {
    for (const ref of snapshot.keptExternal) {
      this.sql.insertBlobRef.run(sessionId, ref.hash, ref.mime, ref.size)
    }
    for (const blob of snapshot.keptLegacy) {
      this.sql.insertLegacyBlob.run(sessionId, blob.hash, blob.mime, blob.data)
    }
  }

  /** Collects every external blob hash referenced by `sessionIds` before deleting those threads. */
  collectSessionExternalHashes(sessionIds: readonly string[]): Set<string> {
    const hashes = new Set<string>()
    for (const sessionId of sessionIds) {
      for (const row of this.sql.sessionBlobRefHashes.all(sessionId)) {
        hashes.add(String(row.hash))
      }
    }
    return hashes
  }

  /**
   * Deletes one `(sessionId, hash)` blob reference from both `blobs` and `blob_refs`.
   * Adds `hash` to `deferredOrphans` when a `blob_refs` row was removed so the caller can unlink
   * the external file safely after the SQLite transaction commits.
   */
  deleteSessionRef(sessionId: string, hash: string, deferredOrphans: Set<string>): void {
    this.sql.deleteLegacyBlob.run(sessionId, hash)
    const removed = this.sql.deleteBlobRef.run(sessionId, hash)
    if (Number(removed.changes ?? 0) > 0) deferredOrphans.add(hash)
  }

  /**
   * Unlinks external files for `hashes` that now have zero rows in `blob_refs_by_hash`.
   * Runs under SQLite's `BEGIN IMMEDIATE` write lock so concurrent writers inserting a new
   * `blob_refs` row for the same hash are strictly serialized against file removal.
   */
  pruneUnreferencedFiles(db: DatabaseSync, hashes: Iterable<string>): number {
    if (!this.blobsDir) return 0
    const candidates = [...new Set(hashes)].filter(isValidBlobHash)
    if (candidates.length === 0) return 0

    const { blobsDir } = this
    return this.whileNoneWrites(db, () => {
      let removed = 0
      for (const hash of candidates) {
        if (this.sql.hasAnyBlobRef.get(hash) !== undefined) continue
        if (removeExternalBlobFile(blobsDir, hash)) removed++
      }
      return removed
    })
  }

  /** Removes the files no session names, a crash's leftovers, and returns how many. */
  sweep(db: DatabaseSync): number {
    const { blobsDir } = this
    if (!blobsDir) return 0
    return this.whileNoneWrites(db, () => {
      const referenced = new Set(this.sql.allBlobRefHashes.all().map((row) => String(row.hash)))
      const { removedBlobs, removedTemps, keptBlobs } = sweepExternalBlobs(blobsDir, referenced)
      if (keptBlobs > 0) {
        this.log('warn', `${keptBlobs} media files belong to no session here and were left alone`)
      }
      return removedBlobs + removedTemps
    })
  }

  /** Runs `run` under SQLite's write lock, so no writer adds a reference meanwhile. */
  private whileNoneWrites<T>(db: DatabaseSync, run: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      return run()
    } finally {
      try {
        // Read-only lock guard: rollback releases the write lock without writing to the WAL.
        db.exec('ROLLBACK')
      } catch {
        // Ignore if SQLite already terminated the transaction.
      }
    }
  }
}
