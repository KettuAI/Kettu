// Strictly read-only SQLite access for external CLI session databases (ZCode, OpenCode,
// MiniMax, Cursor, Antigravity). Uses SQLite `immutable=1` URI mode whenever no active WAL
// exists so opening never creates `-wal`/`-shm` sidecars or mutates external DBs, and falls back
// cleanly on write locks or read-only directories.

import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { Platform } from '@shared/platform'

const SQLITE_MAGIC = 'SQLite format 3\0'
const SQLITE_HEADER_BYTES = 100
const SQLITE_MIN_BYTES = 100
const SQLITE_WAL_HEADER_BYTES = 32
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6
const SQLITE_READONLY = 8
const SQLITE_CANTOPEN = 14
const DEFAULT_BUSY_TIMEOUT_MS = 250

let sqliteCtorPromise: Promise<typeof DatabaseSync> | null = null

function loadSqliteCtor(): Promise<typeof DatabaseSync> {
  sqliteCtorPromise ??= import('node:sqlite').then((mod) => mod.DatabaseSync)
  return sqliteCtorPromise
}

export interface ReadOnlySqliteOptions {
  platform?: Platform
  busyTimeoutMs?: number
  /** Force immutable URI mode even when a WAL file is present. */
  forceImmutable?: boolean
}

export interface ReadOnlySqliteResult<T> {
  value: T | null
  locked: boolean
  missing: boolean
}

function sqliteErrorPrimaryCode(error: unknown): number | null {
  const errcode = (error as { errcode?: unknown } | null)?.errcode
  return typeof errcode === 'number' ? errcode & 0xff : null
}

export function isSqliteLockError(error: unknown): boolean {
  const code = sqliteErrorPrimaryCode(error)
  if (code === SQLITE_BUSY || code === SQLITE_LOCKED) return true
  const msg = String((error as { message?: unknown } | null)?.message ?? '')
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg)
}

function isSqliteSidecarDeniedError(error: unknown): boolean {
  const code = sqliteErrorPrimaryCode(error)
  if (code === SQLITE_READONLY || code === SQLITE_CANTOPEN) return true
  const msg = String((error as { message?: unknown } | null)?.message ?? '')
  return /readonly|unable to open database file/i.test(msg)
}

/** Encodes a local filesystem path into a SQLite immutable URI (`file:...?immutable=1`). */
export function toImmutableSqliteUri(file: string, platform: Platform = process.platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  const resolved = p.resolve(file)
  const encodePath = (value: string): string =>
    encodeURI(value).replace(/#/g, '%23').replace(/\?/g, '%3F')
  if (platform === 'win32') {
    if (resolved.startsWith('\\\\')) {
      const unc = resolved.slice(2).replace(/\\/g, '/')
      return `file://${encodePath(unc)}?immutable=1`
    }
    return `file:///${encodePath(resolved.replace(/\\/g, '/'))}?immutable=1`
  }
  return `file:${encodePath(resolved)}?immutable=1`
}

interface SqliteHeaderProbe {
  ready: boolean
  hasActiveWal: boolean
  hasActiveJournal: boolean
}

/** Lock-free header check so we never open truncated/non-SQLite files or disturb active rollback journals. */
function probeSqliteFile(dbPath: string): SqliteHeaderProbe | null {
  let info
  try {
    info = statSync(dbPath, { throwIfNoEntry: false })
  } catch {
    return null
  }
  if (!info || !info.isFile()) return null
  if (info.size < SQLITE_MIN_BYTES) {
    return { ready: false, hasActiveWal: false, hasActiveJournal: false }
  }
  let hasActiveJournal = false
  try {
    const journal = statSync(`${dbPath}-journal`, { throwIfNoEntry: false })
    hasActiveJournal = Boolean(journal && journal.isFile() && journal.size > 0)
  } catch {
    // Ignore transient probe errors.
  }
  let hasActiveWal = false
  try {
    const wal = statSync(`${dbPath}-wal`, { throwIfNoEntry: false })
    hasActiveWal = Boolean(wal && wal.isFile() && wal.size > SQLITE_WAL_HEADER_BYTES)
  } catch {
    // Ignore transient probe errors.
  }
  let fd = -1
  try {
    fd = openSync(dbPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    if (!fstatSync(fd).isFile()) {
      return { ready: false, hasActiveWal, hasActiveJournal }
    }
    const header = Buffer.allocUnsafe(SQLITE_HEADER_BYTES)
    const bytesRead = readSync(fd, header, 0, SQLITE_HEADER_BYTES, 0)
    if (bytesRead < SQLITE_HEADER_BYTES) {
      return { ready: false, hasActiveWal, hasActiveJournal }
    }
    if (header.toString('latin1', 0, 16) !== SQLITE_MAGIC) {
      return { ready: false, hasActiveWal, hasActiveJournal }
    }
    return { ready: true, hasActiveWal, hasActiveJournal }
  } catch {
    return { ready: false, hasActiveWal, hasActiveJournal }
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Opens an external SQLite database strictly read-only and executes `query(db)`.
 * - Prefers SQLite `immutable=1` URI mode when no active `-wal` file exists, preventing `-wal`/`-shm`
 *   sidecar creation on external CLI databases.
 * - Uses `{ readOnly: true, timeout }` + `PRAGMA query_only = ON` when a live `-wal` exists, with
 *   graceful fallback to `immutable=1` if locked or in a read-only directory.
 */
export async function withReadOnlySqlite<T>(
  dbPath: string,
  query: (db: DatabaseSync) => T,
  options: ReadOnlySqliteOptions = {},
): Promise<ReadOnlySqliteResult<T>> {
  const probe = probeSqliteFile(dbPath)
  if (!probe) return { value: null, locked: false, missing: true }
  if (!probe.ready) return { value: null, locked: false, missing: false }
  if (probe.hasActiveJournal) return { value: null, locked: true, missing: false }

  const platform = options.platform ?? (process.platform as Platform)
  const timeout =
    typeof options.busyTimeoutMs === 'number' && Number.isFinite(options.busyTimeoutMs)
      ? Math.max(0, Math.trunc(options.busyTimeoutMs))
      : DEFAULT_BUSY_TIMEOUT_MS
  const Ctor = await loadSqliteCtor()

  const runImmutable = (): T => {
    const uri = toImmutableSqliteUri(dbPath, platform)
    const db = new Ctor(uri, { readOnly: true, timeout })
    try {
      return query(db)
    } finally {
      try {
        db.close()
      } catch {
        // Ignore close errors.
      }
    }
  }

  const runStandardReadOnly = (): T => {
    const db = new Ctor(dbPath, { readOnly: true, timeout })
    try {
      try {
        db.exec(`PRAGMA query_only = ON; PRAGMA busy_timeout = ${timeout};`)
      } catch {
        // Read-only handle still enforces readOnly at the sqlite3_open_v2 layer.
      }
      return query(db)
    } finally {
      try {
        db.close()
      } catch {
        // Ignore close errors.
      }
    }
  }

  if (options.forceImmutable || !probe.hasActiveWal) {
    try {
      return { value: runImmutable(), locked: false, missing: false }
    } catch (error) {
      if (isSqliteLockError(error)) return { value: null, locked: true, missing: false }
      // Fall back to standard readOnly open if URI mode is rejected on a particular platform build.
      try {
        return { value: runStandardReadOnly(), locked: false, missing: false }
      } catch (fallbackError) {
        if (isSqliteLockError(fallbackError)) return { value: null, locked: true, missing: false }
        return { value: null, locked: false, missing: false }
      }
    }
  }

  try {
    return { value: runStandardReadOnly(), locked: false, missing: false }
  } catch (error) {
    if (isSqliteLockError(error) || isSqliteSidecarDeniedError(error)) {
      // Fall back to immutable snapshot read when writer holds an exclusive lock or directory is RO.
      try {
        return { value: runImmutable(), locked: false, missing: false }
      } catch (immutableError) {
        if (isSqliteLockError(immutableError)) return { value: null, locked: true, missing: false }
        return { value: null, locked: isSqliteLockError(error), missing: false }
      }
    }
    return { value: null, locked: false, missing: false }
  }
}

const SAFE_SQL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Lists lowercase table names in a read-only SQLite database. */
export function sqliteTables(db: DatabaseSync): Set<string> {
  try {
    const rows = db
      .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'view')`)
      .all() as { name?: SQLOutputValue }[]
    const out = new Set<string>()
    for (const row of rows) {
      if (typeof row.name === 'string' && row.name.length > 0) {
        out.add(row.name.toLowerCase())
      }
    }
    return out
  } catch {
    return new Set()
  }
}

/** Lists exact column names (keyed by lowercase) for `table` via `PRAGMA table_info`. */
export function sqliteTableColumns(db: DatabaseSync, table: string): Map<string, string> {
  const out = new Map<string, string>()
  if (!SAFE_SQL_IDENT.test(table)) return out
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: SQLOutputValue }[]
    for (const row of rows) {
      if (typeof row.name === 'string' && SAFE_SQL_IDENT.test(row.name)) {
        out.set(row.name.toLowerCase(), row.name)
      }
    }
  } catch {
    // Ignore missing or unreadable tables.
  }
  return out
}

export function sqlText(value: SQLOutputValue | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function sqlNumber(value: SQLOutputValue | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}
