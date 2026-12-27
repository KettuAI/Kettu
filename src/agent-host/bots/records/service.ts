// The Bots' database in the thread worker: opened at the first call, answering in order with the
// threads' requests, and folding its own log.

import path from 'node:path'
import type { ThreadReply } from '../../threads/protocol'
import { startWalFolding } from '../../wal'
import type { LogFn } from '../../storage'
import type { BotRecordCall } from './calls'
import { BOT_RECORDS_FILE, BotRecordsDb, BotRecordsError } from './db'

export class BotRecordsService {
  private db: BotRecordsDb | null = null
  /** Why it did not open; asked again only by the next start. */
  private failed: string | null = null
  private stopFolding: (() => void) | null = null

  constructor(
    private readonly folder: string,
    private readonly log: LogFn,
  ) {}

  answer(id: number, call: BotRecordCall): ThreadReply {
    try {
      return { type: 'result', id, value: this.open().run(call) }
    } catch (error) {
      return {
        type: 'error',
        id,
        message: (error as Error).message,
        code: error instanceof BotRecordsError ? error.code : null,
      }
    }
  }

  private open(): BotRecordsDb {
    if (this.db) return this.db
    if (this.failed !== null) throw new BotRecordsError(this.failed, 'unavailable')
    try {
      this.db = BotRecordsDb.open(path.join(this.folder, BOT_RECORDS_FILE), this.log)
    } catch (error) {
      this.failed = `The Bots database did not open: ${(error as Error).message}`
      throw new BotRecordsError(this.failed, 'unavailable')
    }
    const { db } = this
    this.stopFolding = startWalFolding(
      { 'Bots database': (minBytes) => db.foldWal(minBytes) },
      this.log,
    )
    return db
  }

  /** Shrinks page cache on an already-open Bots database without opening it lazily. */
  shrinkMemory(): void {
    this.db?.shrinkMemory()
  }

  close(): void {
    this.stopFolding?.()
    this.stopFolding = null
    const { db } = this
    this.db = null
    this.failed ??= 'The Bots database is closed'
    try {
      db?.close()
    } catch (error) {
      this.log('warn', `Closing the Bots database failed: ${(error as Error).message}`)
    }
  }
}
