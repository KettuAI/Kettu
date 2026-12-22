// Keeps the write-ahead logs of the host's databases small while it runs. SQLite copies a log back
// into its database by itself, but never shortens the file, and copies nothing past what a reader
// still uses, so a busy database's log grows until a quit has more to fold than time to do it.

import { statSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'

/** A log larger than this is folded; SQLite's own checkpoints start at about 4 MB. */
export const WAL_FOLD_BYTES = 8 * 1024 * 1024
export const WAL_CHECK_MS = 60_000
/** How long the last fold, in a close, waits for a reader. */
export const WAL_CLOSE_WAIT_MS = 250

function checkpoint(db: DatabaseSync, mode: 'PASSIVE' | 'TRUNCATE'): boolean {
  const row = db.prepare(`PRAGMA wal_checkpoint(${mode})`).get()
  return Number(row?.busy) === 0 && Number(row?.checkpointed) >= Number(row?.log)
}

function withBusyTimeout<T>(db: DatabaseSync, ms: number, run: () => T): T {
  const before = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout ?? 0)
  db.exec(`PRAGMA busy_timeout = ${ms}`)
  try {
    return run()
  } finally {
    db.exec(`PRAGMA busy_timeout = ${before}`)
  }
}

/**
 * Copies the log of `file` into the database and empties it once it is over `minBytes`. It waits
 * for no other connection: with a reader in the way it returns false, and the next call tries
 * again.
 */
export function foldWal(db: DatabaseSync, file: string, minBytes = WAL_FOLD_BYTES): boolean {
  const size = statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0
  if (size <= minBytes) return true
  return withBusyTimeout(db, 0, () => checkpoint(db, 'PASSIVE') && checkpoint(db, 'TRUNCATE'))
}

/** The fold of a close, which gives a reader a moment to finish but never the whole quit. */
export function foldWalToClose(db: DatabaseSync): void {
  withBusyTimeout(db, WAL_CLOSE_WAIT_MS, () => checkpoint(db, 'TRUNCATE'))
}

export interface WalFoldingOptions {
  everyMs?: number
  minBytes?: number
}

/**
 * Folds each database's log every `everyMs`, in the worker that owns it and between its requests.
 * One that fails is left for the next time, and logged once until it works again. Returns what
 * stops it.
 */
export function startWalFolding(
  folds: Readonly<Record<string, (minBytes: number) => void>>,
  log: (level: 'warn', message: string) => void,
  { everyMs = WAL_CHECK_MS, minBytes = WAL_FOLD_BYTES }: WalFoldingOptions = {},
): () => void {
  const failing = new Set<string>()
  const timer = setInterval(() => {
    for (const [name, fold] of Object.entries(folds)) {
      try {
        fold(minBytes)
        failing.delete(name)
      } catch (error) {
        if (!failing.has(name)) {
          log('warn', `Could not fold the ${name} WAL, will try again: ${(error as Error).message}`)
        }
        failing.add(name)
      }
    }
  }, everyMs)
  timer.unref()
  return () => clearInterval(timer)
}
