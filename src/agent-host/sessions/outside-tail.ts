// Outside-session transcript tail baseline tracking, Antigravity post-turn flush settle retries,
// and replay compaction metadata preservation for SessionManager.

import {
  harnessOf,
  type CompactionTrigger,
  type Patch,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import {
  outsideConfigDirOf,
  usesTailBaselineHarness,
  type OutsideReader,
} from '../outside-sessions'
import type { SessionRecord } from '../storage'
import type { Live, ProactiveCompactRun } from './live'
import { workDir } from './worktree-records'

/** Allowed mtime skew when backfilling legacy records without a persisted `outsideTail`. */
const OUTSIDE_MTIME_SKEW_MS = 2_000

/** Delays (ms) for Antigravity post-turn settle checks to absorb async `transcript.jsonl` flushes. */
const AGY_TAIL_SETTLE_DELAYS_MS = [80, 200] as const

export interface OutsideTailHost {
  outside(): OutsideReader | undefined
  isStopped(): boolean
  has(sessionId: string): boolean
  isSharedOutside(record: SessionRecord): boolean
  isLiveIdleConnected(live: Live): boolean
  saveIndex(sessionId: string): void
}

/**
 * Tracks serialized `outsideTail` reads/updates and bounded post-turn Antigravity settle timers
 * so `agy`'s asynchronous `transcript.jsonl` flush (~80–160ms after ACP `end_turn`) updates the
 * baseline before visibility/poll checks run.
 */
export class OutsideTailTracker {
  private readonly noting = new Map<string, Promise<void>>()
  private readonly settleTimers = new Map<string, ReturnType<typeof setTimeout>[]>()

  constructor(private readonly host: OutsideTailHost) {}

  /** Whether an outside program wrote to the session since its thread last captured the tail. */
  async writtenOutside(record: SessionRecord): Promise<boolean> {
    if (!this.host.isSharedOutside(record)) return false
    const outside = this.host.outside()
    if (!outside) return false
    const pendingNote = this.noting.get(record.id)
    if (pendingNote) await pendingNote.catch(() => {})
    const tail = await outside
      .tail(record.agentId, workDir(record), record.acpSessionId, outsideConfigDirOf(record))
      .catch(() => null)
    if (!tail?.outside) return false
    if (usesTailBaselineHarness(harnessOf(record.agentId))) {
      // For pre-existing cached Codex/Pi/Antigravity sessions without a recorded baseline, replay
      // only when the transcript file mtime is clearly newer than the session's last updatedAt
      // (allowing 2s for async transcript flush skew); otherwise backfill.
      if (record.outsideTail === undefined) {
        if (
          tail.updatedAt !== undefined &&
          tail.updatedAt > record.updatedAt + OUTSIDE_MTIME_SKEW_MS
        ) {
          return true
        }
        record.outsideTail = tail.uuid
        this.host.saveIndex(record.id)
        return false
      }
      return tail.uuid !== record.outsideTail
    }
    return tail.uuid !== record.outsideTail
  }

  /** Keeps the last message an outside program wrote that the thread now holds, after a replay or turn. */
  note(record: SessionRecord): Promise<void> {
    const harness = harnessOf(record.agentId)
    const outside = this.host.outside()
    if (
      !outside ||
      (harness !== 'claude-code' && !usesTailBaselineHarness(harness)) ||
      record.acpSessionId === ''
    ) {
      return Promise.resolve()
    }
    const prev = this.noting.get(record.id)
    const run = (async () => {
      if (prev) await prev.catch(() => {})
      if (this.host.isStopped() || !this.host.has(record.id) || record.acpSessionId === '') return
      const tail = await outside
        .tail(record.agentId, workDir(record), record.acpSessionId, outsideConfigDirOf(record))
        .catch(() => null)
      if (!tail?.outside || tail.uuid === record.outsideTail) return
      record.outsideTail = tail.uuid
      this.host.saveIndex(record.id)
    })().finally(() => {
      if (this.noting.get(record.id) === run) this.noting.delete(record.id)
    })
    this.noting.set(record.id, run)
    return run
  }

  /** Schedules short follow-up tail captures for Antigravity after a Kettu turn ends. */
  scheduleAgySettle(live: Live): void {
    if (harnessOf(live.record.agentId) !== 'antigravity' || !this.host.outside()) return
    this.cancelSettle(live.id)
    const timers: ReturnType<typeof setTimeout>[] = []
    for (const delay of AGY_TAIL_SETTLE_DELAYS_MS) {
      const timer = setTimeout(() => {
        const idx = timers.indexOf(timer)
        if (idx >= 0) timers.splice(idx, 1)
        if (timers.length === 0 && this.settleTimers.get(live.id) === timers) {
          this.settleTimers.delete(live.id)
        }
        if (this.host.isStopped() || !this.host.isLiveIdleConnected(live)) return
        void this.note(live.record)
      }, delay)
      timer.unref?.()
      timers.push(timer)
    }
    this.settleTimers.set(live.id, timers)
  }

  /** Cancels pending post-turn Antigravity transcript-tail settle checks for `sessionId`. */
  cancelSettle(sessionId: string): void {
    const timers = this.settleTimers.get(sessionId)
    if (!timers) return
    this.settleTimers.delete(sessionId)
    for (const timer of timers) clearTimeout(timer)
  }

  /** Cancels all pending post-turn settle timers (e.g. during shutdown). */
  cancelAll(): void {
    for (const id of [...this.settleTimers.keys()]) this.cancelSettle(id)
  }
}

export interface ReplayedCompactionMeta {
  turn: number
  trigger?: CompactionTrigger
  summary: string
}

/** Snapshots existing compaction divider trigger/summary metadata by non-shown user turn index. */
export function snapshotCompactionMeta(thread: ThreadState): ReplayedCompactionMeta[] | null {
  const out: ReplayedCompactionMeta[] = []
  let turn = 0
  for (const id of thread.order) {
    const entry = thread.byId[id]
    if (!entry) continue
    if (entry.kind === 'user' && entry.shown !== true) {
      turn++
    } else if (entry.kind === 'compaction') {
      out.push({
        turn,
        ...(entry.trigger !== undefined ? { trigger: entry.trigger } : {}),
        summary: entry.summary,
      })
    }
  }
  return out.length > 0 ? out : null
}

/** Restores snapshotted compaction trigger/summary metadata onto a matching replayed divider. */
export function mergeReplayedCompaction(
  live: Live,
  entry: Extract<ThreadEntry, { kind: 'compaction' }>,
): Extract<ThreadEntry, { kind: 'compaction' }> {
  if (!live.replaying || !live.replayCompactions) return entry
  const matchIdx = live.replayCompactions.findIndex((item) => item.turn === live.replayUserTurns)
  if (matchIdx < 0) return entry
  const [meta] = live.replayCompactions.splice(matchIdx, 1)
  if (live.replayCompactions.length === 0) live.replayCompactions = null
  const trigger = entry.trigger ?? meta?.trigger
  const summary = entry.summary !== '' ? entry.summary : (meta?.summary ?? '')
  if (trigger === entry.trigger && summary === entry.summary) return entry
  return {
    ...entry,
    summary,
    ...(trigger !== undefined ? { trigger } : {}),
  }
}

/** Builds patches settling any still-in-progress compaction dividers belonging to a failed/aborted run. */
export function backgroundCompactionEndPatches(
  live: Live,
  run: ProactiveCompactRun,
  outcome: 'failed' | 'aborted',
): Patch[] {
  return [...run.entryIds].flatMap((id): Patch[] => {
    const entry = live.thread.byId[id]
    return entry?.kind === 'compaction' && entry.status === 'in_progress'
      ? [
          {
            op: 'entry.update',
            id,
            changes: { status: outcome === 'failed' ? 'failed' : 'cancelled' },
          },
        ]
      : []
  })
}

/** Synchronously signals an in-flight proactive `/compact` to abort and cancel upstream. */
export function cancelProactiveCompactRun(live: Live): void {
  const run = live.proactiveCompact
  if (!run) return
  run.aborted = true
  if (run.cancelling) return
  run.cancelling = true
  if (!run.connection.isClosed && run.acpSessionId) {
    void run.connection.cancel(run.acpSessionId).catch(() => {})
  }
}

/** Cancels an in-flight proactive `/compact` and waits (with bounded fallback) for it to settle. */
export async function abortProactiveCompactRun(live: Live, fallbackMs: number): Promise<void> {
  const run = live.proactiveCompact
  if (!run) return
  cancelProactiveCompactRun(live)
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      run.promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, fallbackMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    if (live.proactiveCompact === run) live.proactiveCompact = null
  }
}
