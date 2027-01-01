// Writing a thread to the store, and leaving out of memory what is stored.

import { type Patch, coalescePatches, type PatchBatch, type ThreadEntry } from '@shared/thread'
import { isDiskFullError } from '../disk-full'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import {
  type StoredThread,
  type PositionedEntry,
  type ThreadWrite,
  storedSession,
  PAGE_LIMIT,
  opensTurn,
  WINDOW_TURNS,
  LEFT_KINDS,
  settled,
} from '../threads/model'
import { ThreadStoreError } from '../threads/store'
import type { Live } from './live'
import type { SessionTimings, SessionManagerDeps } from './deps'
import { TRIM_BATCH, MAX_RETRY_MS } from './constants'
import {
  type StoredRecoveryHost,
  retryRecoverStoredThread,
  drainPendingCheckpoint,
  noteUnloadedWriteConflict,
} from './stored-recovery'
import {
  downgradeOutputPatches,
  livePatchImageRefs,
  canCheckpointStoredThread,
  holdsWholeLiveThread,
  markRewriteFrom,
  prepareEntryImagesForWrite,
  trackInFlightBlobs,
  downgradeLiveEntryImages,
  downgradeSetAsideImages,
  heldFromPosition,
} from './stored-entries'
import { isSyntheticOnlyConfig } from './config-values'
import { patchFlushPolicy } from './patch-flush'
import type { ThreadPages } from './thread-pages'

/** What it needs of the session manager. */
export interface CheckpointsHost {
  readonly timings: SessionTimings
  readonly now: () => number
  readonly watchers: Map<string, Set<string>>
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly storedRecovery: StoredRecoveryHost
  readonly threadPages: ThreadPages
  stopped(): boolean
  noteDiskWriteSucceeded(source: string, sessionId?: string): void
  hasActiveTransition(
    live: Live,
    options?: {
      ignoreHandoff?: boolean
      ignoreRewinding?: boolean
      ignoreHistoryEdit?: boolean
      ignoreTurnUndo?: boolean
      ignoreBranchSwitch?: boolean
    },
  ): boolean
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
  reportDiskFull(source: string, sessionId?: string): void
}

/** Saves the entries of a thread and trims what stays in memory. */
export class Checkpoints {
  constructor(private readonly host: CheckpointsHost) {}

  scheduleFlush(live: Live): void {
    if (live.queue.length === 0 || live.silentReplay) return
    const { mode, intervalMs } = patchFlushPolicy(live.queue, this.host.timings)
    if (live.timer) {
      // 若当前挂起的是 32ms 流式定时器，而队列新混入了结构/状态/权限补丁，则立刻升档按 flushMs 重排。
      if (live.timerMode === 'normal' || live.timerMode === mode) return
      clearTimeout(live.timer)
      live.timer = null
      live.timerMode = null
    }
    const wait = Math.max(0, live.lastFlushAt + intervalMs - this.host.now())
    live.timerMode = mode
    live.timer = setTimeout(() => {
      live.timer = null
      live.timerMode = null
      this.flushPatches(live)
    }, wait)
  }

  /** Every flush is one batch with the next `seq`, whether or not a port watches. */
  flushPatches(live: Live): void {
    if (live.silentReplay) return
    if (live.timer) {
      clearTimeout(live.timer)
      live.timer = null
      live.timerMode = null
    }
    if (live.queue.length === 0) return
    const patches = coalescePatches(live.queue)
    live.queue = []
    live.seq++
    live.lastFlushAt = this.host.now()
    const ports = this.host.watchers.get(live.id)
    if (ports && ports.size > 0) {
      const batch: PatchBatch = { sessionId: live.id, seq: live.seq, patches }
      let cachedLegacy: PatchBatch | null = null
      const legacy = patches.some((patch) => patch.op === 'entry.appendOutput')
        ? () => (cachedLegacy ??= downgradeOutputPatches(live.thread.byId, batch))
        : undefined
      const withImageRefs = livePatchImageRefs(live, patches, () => this.scheduleCheckpoint(live))
      this.host.deps.events.patches(batch, [...ports], legacy, withImageRefs)
    }
  }

  // Checkpoints: each session's thread goes to the thread store, so it opens without its agent.

  hasChanges(live: Live): boolean {
    return (
      live.rewrite ||
      live.sessionDirty ||
      live.dirty.size > 0 ||
      live.blobs.size > 0 ||
      live.cutAt !== null ||
      live.setAsideDirty ||
      live.unloadedStoredRetry === true
    )
  }

  scheduleCheckpoint(live: Live): void {
    if (live.checkpointTimer || !this.host.deps.threads || this.host.stopped() || live.replaying)
      return
    if (!live.saved || live.partial || (live.emptyReplay && live.thread.order.length === 0)) return
    if (!this.hasChanges(live)) return
    const wait = Math.max(this.host.timings.checkpointMs, live.retryAt - this.host.now())
    live.checkpointTimer = setTimeout(() => {
      live.checkpointTimer = null
      this.checkpoint(live)
    }, wait)
  }

  /**
   * Writes what changed since the last checkpoint. The store answers in order, so a later read
   * sees it. After a write that failed, the next waits, longer after each failure, unless it is
   * the last before the session leaves memory (`final`).
   */
  checkpoint(live: Live, options: { afterShutdown?: boolean; final?: boolean } = {}): void {
    const afterShutdown = options.afterShutdown ?? false
    const final = options.final ?? afterShutdown
    if (live.checkpointTimer) {
      clearTimeout(live.checkpointTimer)
      live.checkpointTimer = null
    }
    const store = this.host.deps.threads
    if (
      !store ||
      (this.host.stopped() && !afterShutdown) ||
      live.removing ||
      this.host.live.get(live.id) !== live ||
      !this.host.records.has(live.id) ||
      live.replaying ||
      live.partial ||
      (live.emptyReplay && live.thread.order.length === 0) ||
      !live.saved
    ) {
      return
    }
    if (!canCheckpointStoredThread(live.record) || !this.hasChanges(live)) return
    if (live.unloadedStoredRetry) {
      if (afterShutdown || live.closing || live.unloadedRecovering) return
      if (!final && live.retryAt > this.host.now()) {
        this.scheduleCheckpoint(live)
        return
      }
      retryRecoverStoredThread(this.host.storedRecovery, live)
      return
    }
    if (live.expectEmptyInFlight) {
      live.checkpointPending = true
      if (final) live.checkpointPendingFinal = true
      if (afterShutdown) live.checkpointPendingAfterShutdown = true
      return
    }
    if (!final && live.inFlightWrites > 0) {
      // 上一笔写入尚未落盘时不再重复向 writer 排队，待其完成后合并写入最新脏集。
      live.checkpointPending = true
      return
    }
    if (!final && live.retryAt > this.host.now()) {
      this.scheduleCheckpoint(live)
      return
    }
    let replace = live.rewrite
    if (replace && !holdsWholeLiveThread(live)) {
      live.rewrite = false
      replace = false
      if (!live.unloadedStored) {
        markRewriteFrom(live, 0)
        live.setAsideDirty = true
      }
      this.host.deps.diagnostics.log(
        'warn',
        `Session ${live.id} holds only part of its thread; storing it again from position ${live.cutAt}`,
      )
    }
    if (replace || live.cutAt !== null) {
      this.host.deps.onThreadHistoryChanged?.(live.id)
    }
    const rawEntries: PositionedEntry[] = []
    for (const id of replace ? live.thread.order : live.dirty) {
      const entry = live.thread.byId[id]
      const pos = live.positions.get(id)
      if (entry && pos !== undefined) rawEntries.push({ pos, entry })
    }
    const blobs = [...live.blobs.values()]
    // Extract large inline image payloads before writing so multi-MB base64 strings avoid
    // cross-thread copying and can be downgraded to blob refs once persisted.
    const seenImageData = new Map<string, string>()
    const prepared = prepareEntryImagesForWrite(rawEntries, blobs, { seenData: seenImageData })
    const setAsidePrepared =
      replace || live.setAsideDirty
        ? prepareEntryImagesForWrite(live.setAside ?? [], blobs, { seenData: seenImageData })
        : null
    const inboxKeepBlobs =
      replace || setAsidePrepared !== null
        ? [...(this.host.deps.agentInbox?.blobHashesForSession(live.id) ?? [])]
        : []
    const change: ThreadWrite = {
      head: { agentId: live.record.agentId, acpSessionId: live.record.acpSessionId },
      entries: prepared.entries,
      ...(replace ||
      live.sessionDirty ||
      (final &&
        live.thread.session.config.length > 0 &&
        !isSyntheticOnlyConfig(live.thread.session.config))
        ? { session: storedSession(live.thread.session, live.lastCompletedRequest) }
        : {}),
      ...(replace ? { replace: true } : {}),
      ...(blobs.length > 0 ? { blobs } : {}),
      ...(inboxKeepBlobs.length > 0 ? { keepBlobs: inboxKeepBlobs } : {}),
      ...(!replace && live.cutAt !== null ? { cut: live.cutAt } : {}),
      ...(setAsidePrepared ? { setAside: setAsidePrepared.entries } : {}),
      ...(final ? { checkpoint: true } : {}),
      ...(live.unloadedStored ? { expectEmpty: true } : {}),
    }
    live.dirty = new Set()
    live.sessionDirty = false
    live.rewrite = false
    const write = ++live.writes
    trackInFlightBlobs(live.inFlightBlobs, write, blobs)
    live.blobs = new Map()
    live.cutAt = null
    live.setAsideDirty = false
    live.inFlightWrites++
    if (change.expectEmpty) live.expectEmptyInFlight = true
    live.checkpointPending = false
    live.checkpointPendingFinal = false
    live.checkpointPendingAfterShutdown = false
    const pending = store.write(live.id, change).then(
      () => {
        live.inFlightBlobs.delete(write)
        if (change.expectEmpty) live.unloadedStored = false
        live.writeFailures = 0
        live.retryAt = 0
        this.host.noteDiskWriteSucceeded(`threads:${live.id}`, live.id)
        // 仅在 SQLite 落盘成功后，把内存中对应的 base64 大图片替换为 blob 引用释放堆内存（不发 patch、不标脏）。
        if (this.host.live.get(live.id) === live) {
          if (prepared.downgrades.size > 0) {
            downgradeLiveEntryImages(live.thread.byId, prepared.downgrades)
          }
          if (setAsidePrepared && setAsidePrepared.downgrades.size > 0 && live.setAside) {
            downgradeSetAsideImages(live.setAside, setAsidePrepared.downgrades)
          }
        }
        drainPendingCheckpoint(this.host.storedRecovery, live, change, true)
        if (this.host.live.get(live.id) === live) this.trim(live)
        return true
      },
      (error: unknown) => {
        this.writeFailed(live, change, write, error)
        live.inFlightBlobs.delete(write)
        drainPendingCheckpoint(this.host.storedRecovery, live, change, false)
        return false
      },
    )
    live.lastWrite = pending
  }

  /**
   * Resolves once what the session holds now is in the thread store, or cannot be written yet. A
   * checkpoint made while a write is in flight only marks itself pending, so a read of the store
   * after it would miss what changed since; this waits for the write that takes it.
   */
  async flushed(live: Live): Promise<void> {
    this.checkpoint(live)
    const inFlight = live.lastWrite
    await inFlight
    if (live.lastWrite !== inFlight) await live.lastWrite
  }

  /**
   * Once what memory holds is stored, lets the agent's messages, thoughts and tool calls before the
   * recent turns go, as a window read leaves them: the store keeps them, and they are read back
   * when something needs them. An entry still changing, or one a running task shows, stays.
   */
  private trim(live: Live): void {
    if (
      live.inFlightWrites > 0 ||
      live.replaying ||
      live.partial ||
      live.unloadedStored ||
      live.rewrite ||
      live.cutAt !== null ||
      live.setAsideDirty ||
      this.host.hasActiveTransition(live) ||
      live.wholeLoading ||
      live.wholeUntil > this.host.now() ||
      live.record.rewound ||
      live.closing ||
      live.removing
    ) {
      return
    }
    const { order, byId } = live.thread
    const held = this.host.threadPages.indexAt(live, live.windowFrom)
    if (order.length - held < PAGE_LIMIT + TRIM_BATCH) return
    // The window opens at a turn, with PAGE_LIMIT entries and WINDOW_TURNS turns from it.
    let opens = -1
    let turns = 0
    for (let i = order.length - 1; i > held; i--) {
      if (!opensTurn(byId[order[i]!]!, byId[order[i - 1]!]!)) continue
      turns++
      if (order.length - i >= PAGE_LIMIT && turns >= WINDOW_TURNS) {
        opens = i
        break
      }
    }
    const from = opens > held ? live.positions.get(order[opens]!) : undefined
    if (from === undefined) return
    const shown = new Set<string>()
    for (const task of live.thread.session.background ?? []) {
      if (task.entryId) shown.add(task.entryId)
    }
    const going = new Set<string>()
    for (let i = held; i < opens; i++) {
      const id = order[i]!
      const entry = byId[id]!
      if (!LEFT_KINDS.includes(entry.kind) || live.dirty.has(id) || shown.has(id)) continue
      // A plan stays, for the revision of the next one.
      if (entry.kind === 'tool' && entry.planVersion !== undefined) continue
      if (settled(entry) !== entry) continue
      going.add(id)
    }
    if (going.size < TRIM_BATCH) return
    let kept = 0
    for (const id of order) {
      if (!going.has(id)) order[kept++] = id
    }
    order.length = kept
    for (const id of going) delete byId[id]
    live.windowFrom = from
  }

  /** How many entries of the thread the window left in the store. */
  leftOut(live: Live): number {
    return live.windowFrom > 0 ? live.positions.size - live.thread.order.length : 0
  }

  /** Puts an entry the window left in the store back in memory, in its place. */
  private holdAgain(live: Live, entry: ThreadEntry): void {
    const at = this.host.threadPages.indexAt(live, live.positions.get(entry.id)!)
    live.thread.order.splice(at, 0, entry.id)
    live.thread.byId[entry.id] = entry
  }

  /**
   * An entry the window left in the store, added again, goes back in its place. Clients get it as
   * an update, since one that holds no page with it would put it at the end.
   */
  addBack(live: Live, entry: ThreadEntry): boolean {
    this.holdAgain(live, entry)
    live.dirty.add(entry.id)
    const changes: Record<string, unknown> = { ...entry }
    delete changes.id
    delete changes.kind
    live.queue.push({ op: 'entry.update', id: entry.id, changes } as Patch)
    return true
  }

  /**
   * A change to an entry the window left in the store waits while the entry is read back, then
   * goes as any other; one whose entry cannot be read back is dropped.
   */
  updateLate(live: Live, id: string, patch: Patch): void {
    const held = live.lateLoads.get(id)
    if (held) {
      held.push(patch)
      return
    }
    const patches = [patch]
    live.lateLoads.set(id, patches)
    void this.host.threadPages.readStoredEntry(live.record, id, 'refs').then((entry) => {
      // A replay since started the thread over.
      if (live.lateLoads.get(id) !== patches) return
      live.lateLoads.delete(id)
      if (this.host.live.get(live.id) !== live) return
      if (entry && !(id in live.thread.byId) && live.positions.has(id)) this.holdAgain(live, entry)
      if (id in live.thread.byId) {
        this.host.emit(live, patches)
        return
      }
      this.host.deps.diagnostics.log(
        'warn',
        `Session ${live.id}: dropped ${patches.length} change(s) to entry ${id}, which could not be read back`,
      )
    })
  }

  async readWhole(live: Live): Promise<void> {
    await this.flushed(live)
    const stored = await this.host.readThread(live.record)
    if (this.host.live.get(live.id) !== live || this.leftOut(live) === 0) return
    const { order, byId } = live.thread
    for (const { pos, entry } of stored?.entries ?? []) {
      if (entry.id in byId || live.positions.get(entry.id) !== pos) continue
      byId[entry.id] = entry
      order.push(entry.id)
    }
    order.sort((a, b) => live.positions.get(a)! - live.positions.get(b)!)
    live.windowFrom = heldFromPosition(live)
    if (this.leftOut(live) > 0) {
      this.host.deps.diagnostics.log(
        'warn',
        `Session ${live.id}: ${this.leftOut(live)} earlier entries could not be read back`,
      )
      throw new HostError('unavailable', t('session.earlierUnreadable'))
    }
  }

  /**
   * A write changes nothing when it fails, so the next one takes what it held again. A cut goes
   * again with what follows it, as does a write another went after, since that one's rows took
   * their turn from the rows before them; one that conflicted or replaced the thread goes whole.
   */
  private writeFailed(live: Live, change: ThreadWrite, write: number, error: unknown): void {
    const code = error instanceof ThreadStoreError ? error.code : null
    if (live.unloadedStored && code === 'conflict') {
      noteUnloadedWriteConflict(this.host.storedRecovery, live, change)
      return
    }
    if (change.replace || code === 'conflict' || code === 'corrupt') {
      live.rewrite = true
    } else {
      for (const { entry } of change.entries) live.dirty.add(entry.id)
      if (change.session) live.sessionDirty = true
      if (change.setAside !== undefined) live.setAsideDirty = true
      let from = change.cut ?? Infinity
      if (write !== live.writes) {
        for (const { pos } of change.entries) from = Math.min(from, pos)
      }
      if (from !== Infinity) markRewriteFrom(live, from)
    }
    // Kept for the next write, which takes only the bytes it is handed.
    for (const blob of change.blobs ?? []) {
      if (!live.blobs.has(blob.hash)) live.blobs.set(blob.hash, blob)
    }
    live.writeFailures++
    const wait = Math.min(this.host.timings.checkpointMs * 2 ** live.writeFailures, MAX_RETRY_MS)
    live.retryAt = this.host.now() + wait
    this.host.deps.diagnostics.log(
      'warn',
      `Could not store the thread of session ${live.id}; trying again in ${Math.round(wait / 1000)} s: ${(error as Error).message}`,
    )
    if (this.host.live.get(live.id) !== live) return
    if (code === 'full' || isDiskFullError(error)) {
      this.host.reportDiskFull(`threads:${live.id}`, live.id)
    }
    this.scheduleCheckpoint(live)
  }
}
