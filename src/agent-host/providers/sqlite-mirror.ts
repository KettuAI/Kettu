// WAL-consistent snapshotting and diff-merging for SQLite databases inside a mirrored private run.
//
// Linking a SQLite WAL database file directly into a disposable run folder is unsafe across
// platforms: on Windows, standard users hit EPERM on file symlinks and fall back to a stale
// copyFile that drops all writes on exit, and even when file symlinks succeed, SQLite's Windows
// VFS does not resolve them, causing split-brain `-wal`/`-shm` sidecars and SQLITE_CORRUPT.
// Instead, each configured database is snapshotted atomically through SQLite (`VACUUM INTO`) into
// the run folder beside an immutable baseline copy, and only the rows changed by the run are
// merged back into the user's database in an atomic transaction when the run ends (or on startup
// recovery after a crash).

import { randomBytes } from 'node:crypto'
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite'

const SQLITE_MAGIC = 'SQLite format 3\0'
const SQLITE_HEADER_BYTES = 100
const SQLITE_WAL_HEADER_BYTES = 32
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6

const SNAPSHOT_BUSY_TIMEOUT_MS = 500
const SYNC_BUSY_TIMEOUT_MS = 3_000
const READINESS_RETRY_DELAYS_MS = [40, 80, 160] as const
const BUSY_RETRY_DELAYS_MS = [50, 120, 250, 500] as const

export interface SqliteMirrorEntry {
  /** The user's real SQLite database file. */
  source: string
  /** The isolated SQLite copy inside the private run folder. */
  target: string
  /** Immutable snapshot captured before the run started, or null when `source` had no ready DB. */
  baseline: string | null
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

function isBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const errcode = (error as { errcode?: unknown }).errcode
  if (typeof errcode === 'number') {
    const primary = errcode & 0xff
    if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) return true
  }
  const message = String((error as { message?: unknown }).message ?? '')
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(message)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type ReadinessState = 'ready' | 'busy-journal' | 'not-ready'

/**
 * Lock-free header probe matching SQLite's on-disk header format. Distinguishes a transient active
 * rollback journal (`busy-journal`, worth retrying briefly) from missing, empty, or non-SQLite
 * files (`not-ready`).
 */
async function probeSqliteReadiness(dbPath: string): Promise<ReadinessState> {
  const info = await stat(dbPath).catch(() => null)
  if (!info || !info.isFile() || info.size < SQLITE_HEADER_BYTES) return 'not-ready'

  const journal = await stat(`${dbPath}-journal`).catch(() => null)
  if (journal && journal.isFile() && journal.size > 0) return 'busy-journal'

  const handle = await open(dbPath, 'r').catch(() => null)
  if (!handle) return 'not-ready'
  try {
    const header = Buffer.allocUnsafe(SQLITE_HEADER_BYTES)
    const { bytesRead } = await handle.read(header, 0, SQLITE_HEADER_BYTES, 0)
    if (bytesRead < SQLITE_HEADER_BYTES) return 'not-ready'
    if (header.toString('latin1', 0, 16) !== SQLITE_MAGIC) return 'not-ready'

    const rawPageSize = header.readUInt16BE(16)
    const pageSize = rawPageSize === 1 ? 65_536 : rawPageSize
    if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0 || info.size < pageSize) {
      return 'not-ready'
    }

    const writeVersion = header[18]
    const readVersion = header[19]
    const pageCount = header.readUInt32BE(28)
    const schemaCookie = header.readUInt32BE(40)
    if (pageCount >= 2 && schemaCookie > 0) return 'ready'

    if (writeVersion === 2 && readVersion === 2) {
      const wal = await stat(`${dbPath}-wal`).catch(() => null)
      if (wal && wal.isFile() && wal.size > SQLITE_WAL_HEADER_BYTES) return 'ready'
    }
    return 'not-ready'
  } finally {
    await handle.close().catch(() => {})
  }
}

async function waitSqliteReady(dbPath: string): Promise<boolean> {
  let state = await probeSqliteReadiness(dbPath)
  for (const ms of READINESS_RETRY_DELAYS_MS) {
    if (state !== 'busy-journal') break
    await delay(ms)
    state = await probeSqliteReadiness(dbPath)
  }
  return state === 'ready'
}

async function withBusyRetry<T>(run: () => T, onRetry?: () => Promise<void> | void): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return run()
    } catch (error) {
      lastError = error
      if (attempt < BUSY_RETRY_DELAYS_MS.length && isBusyError(error)) {
        await onRetry?.()
        await delay(BUSY_RETRY_DELAYS_MS[attempt]!)
        continue
      }
      throw error
    }
  }
  throw lastError
}

function vacuumInto(
  dbPath: string,
  destination: string,
  options: { readOnly: boolean; timeout: number },
): void {
  const db = new DatabaseSync(dbPath, options)
  try {
    try {
      db.exec(`PRAGMA busy_timeout = ${options.timeout};`)
    } catch {
      // Constructor timeout still guards lock waits when PRAGMA is restricted.
    }
    db.prepare('VACUUM INTO ?').run(destination)
  } finally {
    db.close()
  }
}

/**
 * Takes a WAL-consistent snapshot of `source` into `target` using SQLite `VACUUM INTO`, never
 * holding a write lock on `source`. When `baseline` is given, writes an immutable copy there for
 * later diff-merging. Returns false when `source` does not exist or is not a ready SQLite DB.
 */
export async function snapshotSqliteDatabase(
  source: string,
  target: string,
  baseline?: string,
): Promise<boolean> {
  if (!(await waitSqliteReady(source))) return false

  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
  const staged = `${target}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await withBusyRetry(
      () => {
        vacuumInto(source, staged, { readOnly: true, timeout: SNAPSHOT_BUSY_TIMEOUT_MS })
      },
      async () => {
        await rm(staged, { force: true }).catch(() => {})
      },
    )
    await chmod(staged, 0o600).catch(() => {})
    await rename(staged, target)
  } catch (error) {
    await rm(staged, { force: true }).catch(() => {})
    if (isBusyError(error) || errorCode(error) === 'ENOENT') return false
    throw error
  }

  if (baseline) {
    await mkdir(path.dirname(baseline), { recursive: true, mode: 0o700 })
    await copyFile(target, baseline)
    await chmod(baseline, 0o600).catch(() => {})
  }
  return true
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function encodeValue(value: SQLOutputValue | undefined): string {
  if (value === undefined) return 'U'
  if (value === null) return 'N'
  if (typeof value === 'bigint') return `I:${value.toString()}`
  if (typeof value === 'number') return `F:${Object.is(value, -0) ? '-0' : String(value)}`
  if (typeof value === 'string') return `S:${value.length}:${value}`
  if (value instanceof Uint8Array) {
    const b64 = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')
    return `B:${value.byteLength}:${b64}`
  }
  return `O:${String(value)}`
}

function encodeTuple(values: readonly (SQLOutputValue | undefined)[]): string {
  return values.map(encodeValue).join('\0')
}

function valuesEqual(a: SQLOutputValue | undefined, b: SQLOutputValue | undefined): boolean {
  if (a === b) return true
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false
    return (
      Buffer.compare(
        Buffer.from(a.buffer, a.byteOffset, a.byteLength),
        Buffer.from(b.buffer, b.byteOffset, b.byteLength),
      ) === 0
    )
  }
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) {
    return true
  }
  return false
}

interface TableSchema {
  name: string
  createSql: string
  indexSqls: string[]
  columns: string[]
  pkColumns: string[]
}

interface UpsertRow {
  row: Record<string, SQLOutputValue>
  /**
   * Non-PK columns changed relative to `baseline` for an existing primary-key row, or `null` when
   * the row is newly inserted (or has no baseline) and requires a full-row upsert.
   */
  changedColumns: string[] | null
}

interface TableDiff {
  schema: TableSchema
  upserts: UpsertRow[]
  deleteKeys: SQLInputValue[][]
  deleteRows: Record<string, SQLOutputValue>[]
}

function readUserTables(db: DatabaseSync): TableSchema[] {
  const tableRows = db
    .prepare(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL`,
    )
    .all() as Array<{ name?: unknown; sql?: unknown }>
  const indexRows = db
    .prepare(
      `SELECT tbl_name, sql FROM sqlite_master
       WHERE type = 'index' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL`,
    )
    .all() as Array<{ tbl_name?: unknown; sql?: unknown }>

  const indexesByTable = new Map<string, string[]>()
  for (const row of indexRows) {
    if (typeof row.tbl_name !== 'string' || typeof row.sql !== 'string') continue
    const list = indexesByTable.get(row.tbl_name) ?? []
    list.push(row.sql)
    indexesByTable.set(row.tbl_name, list)
  }

  const schemas: TableSchema[] = []
  for (const row of tableRows) {
    if (typeof row.name !== 'string' || typeof row.sql !== 'string') continue
    // Virtual tables manage their own shadow storage and cannot be safely diffed row-by-row.
    if (/^\s*create\s+virtual\s+table\b/i.test(row.sql)) continue
    const colRows = db.prepare(`PRAGMA table_info(${quoteIdent(row.name)})`).all() as Array<{
      name?: unknown
      pk?: unknown
    }>
    const columns: string[] = []
    const pkEntries: Array<{ name: string; order: number }> = []
    for (const col of colRows) {
      if (typeof col.name !== 'string') continue
      columns.push(col.name)
      const pkOrder = typeof col.pk === 'bigint' ? Number(col.pk) : Number(col.pk ?? 0)
      if (pkOrder > 0) pkEntries.push({ name: col.name, order: pkOrder })
    }
    if (columns.length === 0) continue
    pkEntries.sort((a, b) => a.order - b.order)
    schemas.push({
      name: row.name,
      createSql: row.sql,
      indexSqls: indexesByTable.get(row.name) ?? [],
      columns,
      pkColumns: pkEntries.map((entry) => entry.name),
    })
  }
  return schemas
}

function readTableColumns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as Array<{
    name?: unknown
  }>
  return rows.flatMap((row) => (typeof row.name === 'string' ? [row.name] : []))
}

function readAllRows(
  db: DatabaseSync,
  table: string,
  columns: readonly string[],
): Record<string, SQLOutputValue>[] {
  const select = columns.map(quoteIdent).join(', ')
  return db.prepare(`SELECT ${select} FROM ${quoteIdent(table)}`).all() as Record<
    string,
    SQLOutputValue
  >[]
}

function computeDiffs(materializedPath: string, baselinePath: string | null): TableDiff[] {
  const targetDb = new DatabaseSync(materializedPath, { readOnly: true, readBigInts: true })
  let baseDb: DatabaseSync | null = null
  try {
    if (baselinePath) {
      try {
        baseDb = new DatabaseSync(baselinePath, { readOnly: true, readBigInts: true })
      } catch {
        baseDb = null
      }
    }
    const diffs: TableDiff[] = []
    for (const schema of readUserTables(targetDb)) {
      const targetRows = readAllRows(targetDb, schema.name, schema.columns)
      const baseCols = baseDb ? readTableColumns(baseDb, schema.name) : []
      const baseHasTable = baseCols.length > 0
      const baseRows = baseDb && baseHasTable ? readAllRows(baseDb, schema.name, baseCols) : []
      const baseColSet = new Set(baseCols)
      const pkSupportedInBase =
        schema.pkColumns.length > 0 &&
        baseHasTable &&
        schema.pkColumns.every((col) => baseColSet.has(col))

      if (schema.pkColumns.length > 0) {
        const baseByPk = new Map<string, Record<string, SQLOutputValue>>()
        if (pkSupportedInBase) {
          for (const row of baseRows) {
            baseByPk.set(encodeTuple(schema.pkColumns.map((col) => row[col])), row)
          }
        }
        const pkSet = new Set(schema.pkColumns)
        const nonPkSharedCols = schema.columns.filter(
          (col) => !pkSet.has(col) && baseColSet.has(col),
        )
        const targetKeys = new Set<string>()
        const upserts: UpsertRow[] = []
        for (const row of targetRows) {
          const key = encodeTuple(schema.pkColumns.map((col) => row[col]))
          targetKeys.add(key)
          const prior = baseByPk.get(key)
          if (!prior) {
            upserts.push({ row, changedColumns: null })
          } else {
            const changedColumns = nonPkSharedCols.filter(
              (col) => !valuesEqual(prior[col], row[col]),
            )
            if (changedColumns.length > 0) {
              upserts.push({ row, changedColumns })
            }
          }
        }
        const deleteKeys: SQLInputValue[][] = []
        if (pkSupportedInBase) {
          for (const [key, prior] of baseByPk) {
            if (!targetKeys.has(key)) {
              deleteKeys.push(schema.pkColumns.map((col) => prior[col] as SQLInputValue))
            }
          }
        }
        if (upserts.length > 0 || deleteKeys.length > 0) {
          diffs.push({ schema, upserts, deleteKeys, deleteRows: [] })
        }
      } else {
        const baseCounts = new Map<string, { row: Record<string, SQLOutputValue>; count: number }>()
        if (baseHasTable && schema.columns.every((col) => baseColSet.has(col))) {
          for (const row of baseRows) {
            const key = encodeTuple(schema.columns.map((col) => row[col]))
            const entry = baseCounts.get(key)
            if (entry) entry.count++
            else baseCounts.set(key, { row, count: 1 })
          }
        }
        const targetCounts = new Map<
          string,
          { row: Record<string, SQLOutputValue>; count: number }
        >()
        for (const row of targetRows) {
          const key = encodeTuple(schema.columns.map((col) => row[col]))
          const entry = targetCounts.get(key)
          if (entry) entry.count++
          else targetCounts.set(key, { row, count: 1 })
        }
        const upserts: UpsertRow[] = []
        const deleteRows: Record<string, SQLOutputValue>[] = []
        for (const [key, entry] of targetCounts) {
          const delta = entry.count - (baseCounts.get(key)?.count ?? 0)
          for (let i = 0; i < delta; i++) upserts.push({ row: entry.row, changedColumns: null })
        }
        for (const [key, entry] of baseCounts) {
          const delta = entry.count - (targetCounts.get(key)?.count ?? 0)
          for (let i = 0; i < delta; i++) deleteRows.push(entry.row)
        }
        if (upserts.length > 0 || deleteRows.length > 0) {
          diffs.push({ schema, upserts, deleteKeys: [], deleteRows })
        }
      }
    }
    return diffs
  } finally {
    baseDb?.close()
    targetDb.close()
  }
}

function normalizeCreateIndexSql(sql: string): string {
  return sql
    .replace(/^(\s*create\s+unique\s+index\s+)(?!if\s+not\s+exists\b)/i, '$1IF NOT EXISTS ')
    .replace(/^(\s*create\s+index\s+)(?!if\s+not\s+exists\b)/i, '$1IF NOT EXISTS ')
}

function applyDiffsToSource(sourcePath: string, diffs: readonly TableDiff[]): void {
  const db = new DatabaseSync(sourcePath, { timeout: SYNC_BUSY_TIMEOUT_MS, readBigInts: true })
  try {
    try {
      db.exec(`PRAGMA busy_timeout = ${SYNC_BUSY_TIMEOUT_MS};`)
    } catch {
      // Constructor timeout still guards lock waits when PRAGMA is restricted.
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const diff of diffs) {
        const { schema } = diff
        let sourceCols = readTableColumns(db, schema.name)
        if (sourceCols.length === 0) {
          db.exec(schema.createSql)
          for (const indexSql of schema.indexSqls) {
            db.exec(normalizeCreateIndexSql(indexSql))
          }
          sourceCols = readTableColumns(db, schema.name)
        }
        const sourceColSet = new Set(sourceCols)
        const commonCols = schema.columns.filter((col) => sourceColSet.has(col))
        if (commonCols.length === 0) continue

        const quotedTable = quoteIdent(schema.name)
        const pkInSource =
          schema.pkColumns.length > 0 && schema.pkColumns.every((col) => sourceColSet.has(col))

        if (pkInSource) {
          if (diff.upserts.length > 0) {
            const pkSet = new Set(schema.pkColumns)
            const nonPkCols = commonCols.filter((col) => !pkSet.has(col))
            const colList = commonCols.map(quoteIdent).join(', ')
            const placeholders = commonCols.map(() => '?').join(', ')
            const fullUpsertSql =
              nonPkCols.length > 0
                ? `INSERT INTO ${quotedTable} (${colList}) VALUES (${placeholders}) ` +
                  `ON CONFLICT (${schema.pkColumns.map(quoteIdent).join(', ')}) DO UPDATE SET ` +
                  nonPkCols
                    .map((col) => `${quoteIdent(col)} = excluded.${quoteIdent(col)}`)
                    .join(', ')
                : `INSERT OR IGNORE INTO ${quotedTable} (${colList}) VALUES (${placeholders})`
            let fullUpsertStmt: ReturnType<DatabaseSync['prepare']> | null = null
            const getFullUpsert = () => (fullUpsertStmt ??= db.prepare(fullUpsertSql))

            const pkWhere = schema.pkColumns.map((col) => `${quoteIdent(col)} IS ?`).join(' AND ')
            const updateStmts = new Map<string, ReturnType<DatabaseSync['prepare']>>()
            const getUpdateStmt = (cols: readonly string[]) => {
              const cacheKey = cols.join('\0')
              let stmt = updateStmts.get(cacheKey)
              if (!stmt) {
                const setClause = cols.map((col) => `${quoteIdent(col)} = ?`).join(', ')
                stmt = db.prepare(`UPDATE ${quotedTable} SET ${setClause} WHERE ${pkWhere}`)
                updateStmts.set(cacheKey, stmt)
              }
              return stmt
            }

            let insertMissingStmt: ReturnType<DatabaseSync['prepare']> | null = null
            const getInsertMissing = () =>
              (insertMissingStmt ??= db.prepare(
                `INSERT INTO ${quotedTable} (${colList}) VALUES (${placeholders})`,
              ))

            for (const { row, changedColumns } of diff.upserts) {
              if (changedColumns === null) {
                getFullUpsert().run(...commonCols.map((col) => row[col] as SQLInputValue))
                continue
              }
              const updateCols = changedColumns.filter(
                (col) => sourceColSet.has(col) && !pkSet.has(col),
              )
              if (updateCols.length === 0) continue
              const result = getUpdateStmt(updateCols).run(
                ...updateCols.map((col) => row[col] as SQLInputValue),
                ...schema.pkColumns.map((col) => row[col] as SQLInputValue),
              )
              // If the source row was deleted concurrently, insert the mirror's full row so the
              // mirror's edit is not silently lost.
              if (Number(result.changes) === 0) {
                getInsertMissing().run(...commonCols.map((col) => row[col] as SQLInputValue))
              }
            }
          }
          if (diff.deleteKeys.length > 0) {
            const where = schema.pkColumns.map((col) => `${quoteIdent(col)} IS ?`).join(' AND ')
            const stmt = db.prepare(`DELETE FROM ${quotedTable} WHERE ${where}`)
            for (const keyValues of diff.deleteKeys) {
              stmt.run(...keyValues)
            }
          }
        } else {
          if (diff.upserts.length > 0) {
            const colList = commonCols.map(quoteIdent).join(', ')
            const placeholders = commonCols.map(() => '?').join(', ')
            const stmt = db.prepare(
              `INSERT INTO ${quotedTable} (${colList}) VALUES (${placeholders})`,
            )
            for (const { row } of diff.upserts) {
              stmt.run(...commonCols.map((col) => row[col] as SQLInputValue))
            }
          }
          if (diff.deleteRows.length > 0) {
            const where = commonCols.map((col) => `${quoteIdent(col)} IS ?`).join(' AND ')
            const stmt = db.prepare(
              `DELETE FROM ${quotedTable} WHERE rowid = (SELECT rowid FROM ${quotedTable} WHERE ${where} LIMIT 1)`,
            )
            for (const row of diff.deleteRows) {
              stmt.run(...commonCols.map((col) => row[col] as SQLInputValue))
            }
          }
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // SQLite rolls back automatically on some errors; keep the original failure.
      }
      throw error
    }
  } finally {
    db.close()
  }
}

/**
 * Materializes `target` (including uncheckpointed WAL frames and WAL crash recovery) into a single
 * clean database file at `destination`. Returns false when `target` is absent or not a valid DB.
 */
async function materializeTarget(target: string, destination: string): Promise<boolean> {
  const info = await lstat(target).catch(() => null)
  if (!info || !info.isFile() || info.isSymbolicLink()) return false
  if (!(await waitSqliteReady(target))) return false

  const clearDestination = async (): Promise<void> => {
    await rm(destination, { force: true }).catch(() => {})
  }

  try {
    try {
      await withBusyRetry(() => {
        // Opening read-write allows SQLite WAL recovery when the harness crashed without `-shm`.
        vacuumInto(target, destination, { readOnly: false, timeout: SYNC_BUSY_TIMEOUT_MS })
      }, clearDestination)
      return true
    } catch (error) {
      if (isBusyError(error)) throw error
      await clearDestination()
      await withBusyRetry(() => {
        vacuumInto(target, destination, { readOnly: true, timeout: SYNC_BUSY_TIMEOUT_MS })
      }, clearDestination)
      return true
    }
  } catch {
    await clearDestination()
    return false
  }
}

/**
 * Atomically installs `materialized` at `source` only when `source` does not exist yet. Returns
 * true when installed, or false when `source` already exists and requires a row-level merge.
 */
async function installIfAbsent(materialized: string, source: string): Promise<boolean> {
  const existing = await lstat(source).catch(() => null)
  if (existing) return false

  await mkdir(path.dirname(source), { recursive: true, mode: 0o700 })
  const staged = `${source}.${randomBytes(4).toString('hex')}.tmp`
  await copyFile(materialized, staged)
  await chmod(staged, 0o600).catch(() => {})
  try {
    await link(staged, source)
    return true
  } catch (error) {
    const code = errorCode(error)
    if (code === 'EEXIST') return false
    if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV' || code === 'EINVAL') {
      const stillAbsent = (await lstat(source).catch(() => null)) === null
      if (stillAbsent) {
        await rename(staged, source)
        return true
      }
      return false
    }
    throw error
  } finally {
    await unlink(staged).catch(() => {})
  }
}

/**
 * Merges changes written to `entry.target` (including uncheckpointed WAL frames) back into
 * `entry.source` without overwriting concurrent writes from other processes.
 */
export async function syncSqliteMirrorBack(entry: SqliteMirrorEntry): Promise<void> {
  const materialized = `${entry.target}.${randomBytes(4).toString('hex')}.sync.db`
  try {
    if (!(await materializeTarget(entry.target, materialized))) return
    if (await installIfAbsent(materialized, entry.source)) return

    const baselinePath =
      entry.baseline && (await waitSqliteReady(entry.baseline)) ? entry.baseline : null
    const diffs = computeDiffs(materialized, baselinePath)
    if (diffs.length === 0) return

    await withBusyRetry(() => applyDiffsToSource(entry.source, diffs))
  } finally {
    await rm(materialized, { force: true }).catch(() => {})
  }
}
