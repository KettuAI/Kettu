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
  /** Called whenever a reconcile has nothing left to do; for tests. */
  onIdle?: () => void
}

// Positions read from the thread database for one slice: a bounded range, however many of the
// entries in it are tool output, so a slice stays short on a file that is not cached.
const WINDOW = 100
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
  private readonly deferred = new Map<string, DeferredSession>()
  private readonly excluded: Set<string>

  constructor(
    private readonly db: ThreadDb,
    private index: SearchIndex,
    private readonly file: string,
    private readonly log: IndexLog,
    private readonly options: IndexerOptions = {},
  ) {
    this.excluded = new Set(options.excludedSessionIds ?? [])
  }

  /** The index, for reads while this worker is the one answering. */
  current(): SearchIndex {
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
      // A search before the first reconcile has to know the index is still to be built.
      const stale = this.stale()
      if (stale.length >= ANNOUNCE_FROM) this.index.setBuild({ done: 0, total: stale.length })
    })
    this.schedule(this.options.startDelayMs ?? 3_000)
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
      if (next.size === 0) return
      const marks = this.index.marks()
      const toRemove: string[] = []
      for (const id of next) {
        if (marks.has(id)) toRemove.push(id)
      }
      if (toRemove.length > 0) {
        this.index.remove(toRemove)
        removedAny = true
      }
    })
    if (startIfPending && !this.started) {
      this.start()
      return
    }
    if (this.started && (reIncluded || removedAny)) {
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
    this.guard(() => this.index.remove(sessionIds))
  }

  /** Re-includes previously excluded sessions and schedules background re-indexing. */
  include(sessionIds: readonly string[]): void {
    if (this.stopped || sessionIds.length === 0) return
    let changed = false
    for (const id of sessionIds) {
      if (this.excluded.delete(id)) changed = true
    }
    if (changed && this.started) this.schedule(0)
  }

  stop(): void {
    this.stopped = true
    this.deferred.clear()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    try {
      this.index.foldWalToClose()
    } catch {
      // The index is derived, and SQLite reads what stays in the WAL the next time it opens.
    }
    this.index.close()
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
      const to = this.db.threadState(sessionId)?.updatedAt
      if (to === undefined) return
      const changes = messageChanges(change.entries)
      if (change.replace) {
        if (changes.deferred.length === 0) {
          this.index.replace(sessionId, changes.upserts, to)
          this.deferred.delete(sessionId)
          return
        }
        // Keep settled entries searchable via a stale mark (to - 1) so a crash before streaming
        // settles still triggers reconcile on next startup.
        const staleMark = to - 1
        this.index.replace(sessionId, changes.upserts, staleMark)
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
          this.index.apply(sessionId, { upserts: changes.upserts, removed, cut }, mark)
        }
        this.deferred.set(sessionId, { baseMark, positions: deferredPositions })
        return
      }

      const from = existing ? existing.baseMark : before
      this.index.apply(sessionId, { upserts: changes.upserts, removed, cut }, { from, to })
      if (existing) this.deferred.delete(sessionId)
    })
  }

  /** Drops sessions whose threads were removed. */
  removed(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) {
      this.deferred.delete(sessionId)
      this.excluded.delete(sessionId)
    }
    this.guard(() => this.index.remove(sessionIds))
  }

  /** The thread database was replaced, so what the index holds may be of threads that are gone. */
  recovered(): void {
    this.deferred.clear()
    if (this.started) this.schedule(0)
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
    this.deferred.clear()
    this.index.close()
    SearchIndex.remove(this.file)
    SearchIndex.removeObsolete(path.dirname(this.file))
    this.index = SearchIndex.open(this.file, this.log)
    await this.reconcile()
    if (!this.stopped) {
      this.index.reclaim()
      this.index.checkpointTruncate()
    }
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
    if (isIndexDamaged(error)) {
      this.log('warn', `Search index is damaged, built again: ${reason}`)
      try {
        this.index.close()
        SearchIndex.remove(this.file)
        this.index = SearchIndex.open(this.file, this.log)
        this.schedule(0)
        return
      } catch (again) {
        this.log('error', `Could not make the search index again: ${String(again)}`)
      }
    } else {
      this.log('warn', `Search index could not be updated, will be checked again: ${reason}`)
    }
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
      try {
        do {
          this.again = false
          await this.catchUp()
        } while (this.again && !this.stopped && !this.cancelCurrent)
      } catch (error) {
        this.failed(error)
      } finally {
        this.working = false
        this.activeReconcile = null
      }
      if (!this.stopped && !this.cancelCurrent) this.options.onIdle?.()
    })()
    this.activeReconcile = run
    return run
  }

  private async catchUp(): Promise<void> {
    const stale = this.stale()
    if (stale.length === 0) {
      if (this.index.build()) this.index.setBuild(null)
      await this.reclaimFreelistSlices()
      return
    }
    const announce = stale.length >= ANNOUNCE_FROM
    if (announce) this.index.setBuild({ done: 0, total: stale.length })
    let done = 0
    for (const sessionId of stale) {
      if (this.stopped || this.cancelCurrent) return
      for (const step = this.read(sessionId); !step.next().done;) {
        await this.rest()
        if (this.stopped || this.cancelCurrent) return
      }
      done++
      if (announce) this.index.setBuild({ done, total: stale.length })
      await this.rest()
    }
    if (announce && !this.cancelCurrent) this.index.setBuild(null)
    // Run bounded incremental vacuum slices after rebuilding or dropping excluded session rows.
    await this.reclaimFreelistSlices()
  }

  /** Reclaims freed SQLite pages in bounded slices so dropping excluded sessions shrinks disk size. */
  private async reclaimFreelistSlices(): Promise<void> {
    let reclaimedAny = false
    for (let slice = 0; slice < MAX_RECLAIM_SLICES; slice++) {
      if (this.stopped || this.cancelCurrent) return
      const before = this.index.pragmas().freelistCount
      if (before <= 0) break
      this.index.reclaim()
      reclaimedAny = true
      const after = this.index.pragmas().freelistCount
      if (after <= 0 || after >= before) break
      await this.rest()
    }
    if (reclaimedAny && !this.stopped && !this.cancelCurrent) {
      this.index.checkpointPassive()
    }
  }

  /** The sessions whose index is behind their thread, newest first; drops gone and excluded ones. */
  private stale(): string[] {
    const threads = this.db.threadMarks()
    const known = this.index.marks()
    const gone = [...known.keys()].filter((id) => !threads.has(id) || this.excluded.has(id))
    for (const id of gone) this.deferred.delete(id)
    this.index.remove(gone)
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
  private *read(sessionId: string): Generator<void> {
    if (this.excluded.has(sessionId)) {
      this.deferred.delete(sessionId)
      this.index.remove([sessionId])
      return
    }
    const state = this.db.threadState(sessionId)
    if (!state) {
      this.deferred.delete(sessionId)
      this.index.remove([sessionId])
      return
    }
    this.index.clear(sessionId)
    for (let from = 0; from < state.nextPos; from += WINDOW) {
      if (this.excluded.has(sessionId)) {
        this.deferred.delete(sessionId)
        this.index.remove([sessionId])
        return
      }
      this.index.add(sessionId, this.db.messagesIn(sessionId, from, from + WINDOW))
      if (from + WINDOW < state.nextPos) yield
    }
    if (this.excluded.has(sessionId)) {
      this.deferred.delete(sessionId)
      this.index.remove([sessionId])
      return
    }
    // Read after the last range: what was written meanwhile was applied as it came.
    const mark = this.db.threadState(sessionId)?.updatedAt
    if (mark === undefined) {
      this.deferred.delete(sessionId)
      this.index.remove([sessionId])
      return
    }
    const deferred = this.deferred.get(sessionId)
    if (deferred) {
      // Keep a stale mark while live streaming entries remain deferred so a crash still reconciles,
      // and re-anchor baseMark so settling advances source.updated_at without another full scan.
      const staleMark = mark - 1
      this.index.setMark(sessionId, staleMark)
      deferred.baseMark = staleMark
    } else {
      this.index.setMark(sessionId, mark)
    }
  }

  private rest(): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, this.options.sliceRestMs ?? 2).unref()
    })
  }
}
