// Keeps the search index in step with the thread database, in the worker that writes it: each
// committed write is applied at once, and a reconcile finds what the index missed, which is also
// how the first build goes, a session at a time between the worker's other requests.

import path from 'node:path'
import type { ThreadWrite } from '../threads/model'
import type { ThreadDb } from '../threads/db'
import { isIndexDamaged, type IndexLog, SearchIndex } from './index'
import { messageChanges } from './messages'

export interface IndexerOptions {
  /** How long after the start the first reconcile waits, so the window comes up first. */
  startDelayMs?: number
  /** How long after a failure the next reconcile waits. */
  retryMs?: number
  /** The rest between two slices of a build. */
  sliceRestMs?: number
  /** Initial session IDs excluded from indexing (e.g. archived `bot_work` sessions). */
  excludedSessionIds?: readonly string[]
  /** Called before unlinking and recreating the index file so in-process readers release it. */
  beforeRebuild?: () => Promise<void> | void
  /** Called after recreating the index file so in-process readers may open it again. */
  afterRebuild?: () => Promise<void> | void
  /** Called whenever a reconcile has nothing left to do; for tests. */
  onIdle?: () => void
}

// Positions read from the thread database for one slice: a bounded range, however many of the
// entries in it are tool output, so a slice stays short on a file that is not cached.
const WINDOW = 100
// Threads whose last change is read for one slice.
const MARKS = 100
// A build of fewer sessions than this is not announced: it is a few sessions that fell behind.
const ANNOUNCE_FROM = 5
// Maximum incremental_vacuum slices per reconcile pass so large prunes shrink the file in steps.
const MAX_RECLAIM_SLICES = 50

interface DeferredSession {
  /**
   * The `source.updated_at` mark expected in `search-3.db` when deferral began (null if no row
   * existed yet). Every write since `baseMark` has been applied except `positions`.
   */
  baseMark: number | null
  /** Entry positions whose latest committed write is still streaming or running. */
  positions: Set<number>
}

export class Indexer {
  private timer: ReturnType<typeof setTimeout> | null = null
  private working = false
  private activeReconcile: Promise<void> | null = null
  private cancelCurrent = false
  private rebuilding: Promise<void> | null = null
  private again = false
  private started = false
  private stopped = false
  private index: SearchIndex | null
  private needsRebuild = false
  private lastFailureLog: string | null = null
  private readonly deferred = new Map<string, DeferredSession>()
  private readonly excluded: Set<string>

  constructor(
    private readonly db: ThreadDb,
    index: SearchIndex,
    private readonly file: string,
    private readonly log: IndexLog,
    private readonly options: IndexerOptions = {},
  ) {
    this.index = index
    this.excluded = new Set(options.excludedSessionIds ?? [])
  }

  /** The index, for reads while this worker is the one answering, or null while rebuilding. */
  current(): SearchIndex | null {
    return this.index
  }

  /** Whether `sessionId` is currently excluded from the search index. */
  isExcluded(sessionId: string): boolean {
    return this.excluded.has(sessionId)
  }

  start(): void {
    if (this.stopped) return
    this.started = true
    this.guard(() => {
      const index = this.index
      if (!index) return
      // A search before the first reconcile has to know the index is still to be built.
      const known = index.marks()
      const missing = this.db
        .threadIds()
        .filter((id) => !known.has(id) && !this.excluded.has(id) && !this.deferred.has(id))
      if (missing.length >= ANNOUNCE_FROM) index.setBuild({ done: 0, total: missing.length })
    })
    if (!this.timer) this.schedule(this.options.startDelayMs ?? 3_000)
  }

  /**
   * Replaces the excluded session set, immediately dropping any newly excluded sessions that are
   * currently indexed and scheduling reconciliation for any previously excluded sessions that were
   * re-included. When `startIfPending` is true, also starts a deferred indexer.
   */
  setExcluded(sessionIds: readonly string[], startIfPending = false): void {
    if (this.stopped) return
    const next = new Set(sessionIds)
    let reIncluded = false
    for (const id of this.excluded) {
      if (!next.has(id)) {
        reIncluded = true
        break
      }
    }
    this.excluded.clear()
    for (const id of next) {
      this.excluded.add(id)
      this.deferred.delete(id)
    }
    let removedAny = false
    this.guard(() => {
      const index = this.index
      if (!index || next.size === 0) return
      const marks = index.marks()
      const toRemove: string[] = []
      for (const id of next) {
        if (marks.has(id)) toRemove.push(id)
      }
      if (toRemove.length > 0) {
        index.remove(toRemove)
        removedAny = true
      }
    })
    if (startIfPending && !this.started) {
      this.start()
      return
    }
    if (this.started && !this.needsRebuild && (reIncluded || removedAny)) {
      this.schedule(0)
    }
  }

  /** Excludes sessions from the index and removes any indexed rows they already hold. */
  exclude(sessionIds: readonly string[]): void {
    if (this.stopped || sessionIds.length === 0) return
    for (const id of sessionIds) {
      this.excluded.add(id)
      this.deferred.delete(id)
    }
    this.guard(() => this.index?.remove(sessionIds))
  }

  /** Re-includes previously excluded sessions and schedules background re-indexing. */
  include(sessionIds: readonly string[]): void {
    if (this.stopped || sessionIds.length === 0) return
    let changed = false
    for (const id of sessionIds) {
      if (this.excluded.delete(id)) changed = true
    }
    if (changed && this.started && !this.needsRebuild) this.schedule(0)
  }

  stop(): void {
    this.stopped = true
    this.deferred.clear()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.closeIndex(true)
  }

  /** The mark of a session's thread before a write, which `written` needs. */
  markBefore(sessionId: string): number | null {
    return this.db.threadState(sessionId)?.updatedAt ?? null
  }

  /** Applies a write that was committed; `before` is `markBefore` from just ahead of it. */
  written(sessionId: string, change: ThreadWrite, before: number | null): void {
    this.guard(() => {
      if (this.excluded.has(sessionId)) {
        this.deferred.delete(sessionId)
        return
      }
      const index = this.index
      if (!index || this.needsRebuild) return
      const to = this.db.threadState(sessionId)?.updatedAt
      if (to === undefined) return
      const changes = messageChanges(change.entries)
      if (change.replace) {
        if (changes.deferred.length === 0) {
          index.replace(sessionId, changes.upserts, to)
          this.deferred.delete(sessionId)
          return
        }
        // Keep settled entries searchable via a stale mark (to - 1) so a crash before streaming
        // settles still triggers reconcile on next startup.
        const staleMark = to - 1
        index.replace(sessionId, changes.upserts, staleMark)
        this.deferred.set(sessionId, {
          baseMark: staleMark,
          positions: new Set(changes.deferred),
        })
        return
      }

      const existing = this.deferred.get(sessionId)
      const deferredPositions = existing ? new Set(existing.positions) : new Set<number>()
      if (change.cut !== undefined) {
        for (const pos of deferredPositions) {
          if (pos >= change.cut) deferredPositions.delete(pos)
        }
      }
      const deferredInWrite = new Set(changes.deferred)
      for (const { pos } of change.entries) {
        if (deferredInWrite.has(pos)) deferredPositions.add(pos)
        else deferredPositions.delete(pos)
      }

      const cut = change.cut
      const removed = changes.removed

      if (deferredPositions.size > 0) {
        let baseMark = existing ? existing.baseMark : before
        // If this write created a new session with settled searchable entries alongside streaming
        // ones, seed a stale source row (to - 1) so settled entries are searchable immediately
        // while keeping the session stale in case of a mid-stream crash.
        let mark: { from: number | null; to: number } | null = null
        if (baseMark === null && changes.upserts.length > 0) {
          baseMark = to - 1
          mark = { from: null, to: baseMark }
        }
        if (
          changes.upserts.length > 0 ||
          removed.length > 0 ||
          cut !== undefined ||
          mark !== null
        ) {
          index.apply(sessionId, { upserts: changes.upserts, removed, cut }, mark)
        }
        this.deferred.set(sessionId, { baseMark, positions: deferredPositions })
        return
      }

      const from = existing ? existing.baseMark : before
      index.apply(sessionId, { upserts: changes.upserts, removed, cut }, { from, to })
      if (existing) this.deferred.delete(sessionId)
    })
  }

  /** Drops sessions whose threads were removed. */
  removed(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) {
      this.deferred.delete(sessionId)
      this.excluded.delete(sessionId)
    }
    this.guard(() => this.index?.remove(sessionIds))
  }

  /** The thread database was replaced, so what the index holds may be of threads that are gone. */
  recovered(): void {
    this.deferred.clear()
    if (this.started && !this.needsRebuild) this.schedule(0)
  }

  /**
   * Online lossless rebuild of the derived search index: pauses any in-flight reconcile, deletes
   * the current and obsolete index files, opens a fresh incremental-vacuum index, re-indexes all
   * eligible threads from the read-only thread database in slices, and checkpoints the WAL.
   */
  rebuild(excludedSessionIds?: readonly string[]): Promise<void> {
    if (excludedSessionIds !== undefined) {
      this.excluded.clear()
      for (const id of excludedSessionIds) {
        this.excluded.add(id)
        this.deferred.delete(id)
      }
      if (this.rebuilding) this.again = true
    }
    if (this.rebuilding) return this.rebuilding
    this.rebuilding = this.runRebuild().finally(() => {
      this.rebuilding = null
    })
    return this.rebuilding
  }

  private async runRebuild(): Promise<void> {
    if (this.stopped) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.again = false
    if (this.activeReconcile) {
      this.cancelCurrent = true
      await this.activeReconcile.catch(() => undefined)
      this.cancelCurrent = false
    }
    if (this.stopped) return
    try {
      await this.recreateIndex({ removeObsolete: true })
    } catch (error) {
      if (!this.stopped) {
        this.closeIndex()
        const reason = error instanceof Error ? error.message : String(error)
        this.logFailure('error', `Could not make the search index again: ${reason}`)
        this.schedule(this.options.retryMs ?? 30_000)
      }
      throw error
    }
    if (this.stopped) return
    await this.reconcile()
    if (!this.stopped && this.index && !this.needsRebuild) {
      this.guard(() => {
        this.index?.reclaim()
        this.index?.checkpointTruncate()
      })
    }
  }

  /**
   * Releases this worker's handle and any in-process read-only readers, removes the old files, and
   * opens a fresh index. Keeps `needsRebuild = true` and `index = null` if any step fails so later
   * retries recreate the index before reconciling.
   */
  private async recreateIndex(options: { removeObsolete?: boolean } = {}): Promise<void> {
    this.deferred.clear()
    this.needsRebuild = true
    this.closeIndex()
    await this.options.beforeRebuild?.()
    if (this.stopped || this.cancelCurrent) return
    this.closeIndex()
    SearchIndex.remove(this.file)
    if (options.removeObsolete) SearchIndex.removeObsolete(path.dirname(this.file))
    this.index = SearchIndex.open(this.file, this.log)
    this.needsRebuild = false
    this.lastFailureLog = null
    await this.options.afterRebuild?.()
  }

  private closeIndex(foldWal = false): void {
    const index = this.index
    this.index = null
    if (!index) return
    if (foldWal) {
      try {
        index.foldWalToClose()
      } catch {
        // The index is derived, and SQLite reads what stays in the WAL the next time it opens.
      }
    }
    try {
      index.close()
    } catch {
      // Ignore already-closed or damaged handles while tearing down.
    }
  }

  private logFailure(level: 'warn' | 'error', message: string): void {
    const key = `${level}:${message}`
    if (this.lastFailureLog === key) return
    this.lastFailureLog = key
    this.log(level, message)
  }

  /** Runs `change`, and gives a failure to `failed`: the index is derived, so none is fatal. */
  private guard(change: () => void): void {
    try {
      change()
    } catch (error) {
      this.failed(error)
    }
  }

  private failed(error: unknown): void {
    if (this.stopped) return
    this.deferred.clear()
    const reason = error instanceof Error ? error.message : String(error)
    if (this.needsRebuild) {
      this.closeIndex()
      this.logFailure('error', `Could not make the search index again: ${reason}`)
      this.schedule(this.options.retryMs ?? 30_000)
      return
    }
    if (isIndexDamaged(error)) {
      this.needsRebuild = true
      this.closeIndex()
      this.logFailure('warn', `Search index is damaged, built again: ${reason}`)
      if (this.working) this.again = true
      this.schedule(0)
      return
    }
    this.logFailure('warn', `Search index could not be updated, will be checked again: ${reason}`)
    this.schedule(this.options.retryMs ?? 30_000)
  }

  private schedule(ms: number): void {
    if (this.stopped) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.reconcile()
    }, ms)
    this.timer.unref()
  }

  /**
   * Makes the index match the thread database: drops sessions it no longer has, and reads in
   * those whose mark differs, newest first.
   */
  private reconcile(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.working) {
      this.again = true
      return this.activeReconcile ?? Promise.resolve()
    }
    this.working = true
    const run = (async () => {
      let ok = true
      try {
        do {
          this.again = false
          if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
          }
          if (this.needsRebuild || !this.index) {
            await this.recreateIndex()
            if (this.stopped || this.cancelCurrent) return
          }
          await this.catchUp()
        } while (this.again && !this.stopped && !this.cancelCurrent)
        if (!this.needsRebuild && this.index) this.lastFailureLog = null
      } catch (error) {
        ok = false
        this.failed(error)
      } finally {
        this.working = false
        this.activeReconcile = null
      }
      if (ok && !this.stopped && !this.cancelCurrent && !this.needsRebuild && this.index) {
        this.options.onIdle?.()
      }
    })()
    this.activeReconcile = run
    return run
  }

  private async catchUp(): Promise<void> {
    const index = this.index
    if (!index || this.needsRebuild) return
    const stale = await this.stale(index)
    if (!stale) return
    if (stale.length === 0) {
      if (index.build()) index.setBuild(null)
      await this.reclaimFreelistSlices(index)
      return
    }
    const announce = stale.length >= ANNOUNCE_FROM
    if (announce) index.setBuild({ done: 0, total: stale.length })
    let done = 0
    for (const sessionId of stale) {
      if (this.stopped || this.cancelCurrent || this.needsRebuild || this.index !== index) return
      for (const step = this.read(sessionId, index); !step.next().done;) {
        await this.rest()
        if (this.stopped || this.cancelCurrent || this.needsRebuild || this.index !== index) return
      }
      done++
      if (announce) index.setBuild({ done, total: stale.length })
      await this.rest()
    }
    if (this.stopped || this.cancelCurrent || this.needsRebuild || this.index !== index) return
    if (announce) index.setBuild(null)
    // Run bounded incremental vacuum slices after rebuilding or dropping excluded session rows.
    await this.reclaimFreelistSlices(index)
  }

  /** Reclaims freed SQLite pages in bounded slices so dropping excluded sessions shrinks disk size. */
  private async reclaimFreelistSlices(index: SearchIndex): Promise<void> {
    let reclaimedAny = false
    for (let slice = 0; slice < MAX_RECLAIM_SLICES; slice++) {
      if (this.stopped || this.cancelCurrent || this.needsRebuild || this.index !== index) return
      const before = index.pragmas().freelistCount
      if (before <= 0) break
      index.reclaim()
      reclaimedAny = true
      const after = index.pragmas().freelistCount
      if (after <= 0 || after >= before) break
      await this.rest()
    }
    if (
      reclaimedAny &&
      !this.stopped &&
      !this.cancelCurrent &&
      !this.needsRebuild &&
      this.index === index
    ) {
      index.checkpointPassive()
    }
  }

  /**
   * The sessions whose index is behind their thread, newest first; drops gone and excluded ones.
   * Null when it was stopped on the way.
   */
  private async stale(index: SearchIndex): Promise<string[] | null> {
    const threads = new Map<string, number>()
    for (let after = 0; ;) {
      const read = this.db.threadMarks(after, MARKS)
      for (const { sessionId, mark } of read) threads.set(sessionId, mark)
      if (read.length < MARKS) break
      after = read.at(-1)!.at
      await this.rest()
      if (this.stopped || this.cancelCurrent || this.needsRebuild || this.index !== index)
        return null
    }
    // A thread that was first written meanwhile is in the index, and may not be among those read.
    const known = index.marks()
    const gone = [...known.keys()].filter(
      (id) => this.excluded.has(id) || (!threads.has(id) && !this.db.threadState(id)),
    )
    for (const id of gone) this.deferred.delete(id)
    index.remove(gone)
    return [...threads]
      .filter(([id, mark]) => {
        if (this.excluded.has(id)) return false
        const indexed = known.get(id)
        if (indexed === mark) return false
        const deferred = this.deferred.get(id)
        if (
          deferred &&
          (deferred.baseMark === null ? indexed === undefined : indexed === deferred.baseMark)
        ) {
          return false
        }
        return true
      })
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id)
  }

  /** Reads a session in again, a range of positions at a time. */
  private *read(sessionId: string, index: SearchIndex): Generator<void> {
    if (this.needsRebuild || this.index !== index) return
    if (this.excluded.has(sessionId)) {
      this.deferred.delete(sessionId)
      index.remove([sessionId])
      return
    }
    const state = this.db.threadState(sessionId)
    if (!state) {
      this.deferred.delete(sessionId)
      index.remove([sessionId])
      return
    }
    index.clear(sessionId)
    for (let from = 0; from < state.nextPos; from += WINDOW) {
      if (this.needsRebuild || this.index !== index) return
      if (this.excluded.has(sessionId)) {
        this.deferred.delete(sessionId)
        index.remove([sessionId])
        return
      }
      index.add(sessionId, this.db.messagesIn(sessionId, from, from + WINDOW))
      if (from + WINDOW < state.nextPos) yield
    }
    if (this.needsRebuild || this.index !== index) return
    if (this.excluded.has(sessionId)) {
      this.deferred.delete(sessionId)
      index.remove([sessionId])
      return
    }
    // Read after the last range: what was written meanwhile was applied as it came.
    const mark = this.db.threadState(sessionId)?.updatedAt
    if (mark === undefined) {
      this.deferred.delete(sessionId)
      index.remove([sessionId])
      return
    }
    const deferred = this.deferred.get(sessionId)
    if (deferred) {
      // Keep a stale mark while live streaming entries remain deferred so a crash still reconciles,
      // and re-anchor baseMark so settling advances source.updated_at without another full scan.
      const staleMark = mark - 1
      index.setMark(sessionId, staleMark)
      deferred.baseMark = staleMark
    } else {
      index.setMark(sessionId, mark)
    }
  }

  private rest(): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, this.options.sliceRestMs ?? 2).unref()
    })
  }
}
