// Background incremental compactor for legacy large edit diffs in `threads.db`.
// Runs in the writer worker in bounded slices (mirroring `search/indexer.ts`), verifies every
// compacted diff via reverse-patch equivalence before writing, persists a resumable cursor in
// `maintenance_state`, and reclaims freed pages via `PRAGMA incremental_vacuum(500)`.

import {
  applyReverseHunks,
  COMPACT_DIFF_THRESHOLD,
  compactDiffItem,
  hunksOfDiff,
  type CompactDiffOptions,
} from '@shared/diff-hunks'
import { isToolContent } from '@shared/thread'
import type { CompressibleEntryKind, ThreadDb, ThreadDbLog } from './db'

/** Key under `maintenance_state` tracking the one-shot incremental diff compaction pass. */
export const DIFF_COMPACTION_STATE_KEY = 'diff_compaction_v1'
/** Key under `maintenance_state` tracking the one-shot incremental 4 KB `KTGZ:` backfill pass. */
export const KTGZ_BACKFILL_STATE_KEY = 'ktgz_backfill_v1'

const BACKFILL_KINDS: readonly CompressibleEntryKind[] = ['tool', 'thought', 'agent']

const DEFAULT_START_DELAY_MS = 10_000
const DEFAULT_RETRY_MS = 30_000
const DEFAULT_SLICE_REST_MS = 50
const DEFAULT_BATCH_SIZE = 16
const DEFAULT_VACUUM_PAGES = 500
const MAX_EMPTY_SESSIONS_PER_SLICE = 32

export interface DiffCompactorOptions {
  /** Delay after worker startup before scanning so startup stays fast. */
  startDelayMs?: number
  /** Delay after a non-fatal error before retrying. */
  retryMs?: number
  /** Rest between slices so live writes are never starved. */
  sliceRestMs?: number
  /** Maximum candidate tool rows inspected per slice. */
  batchSize?: number
  /** Maximum pages reclaimed per `PRAGMA incremental_vacuum(N)` step. */
  vacuumPages?: number
  /** Optional compaction overrides (mainly for tests). */
  compactOptions?: CompactDiffOptions
  /** Called once compaction reaches `done` (or finds nothing to do); for tests. */
  onIdle?: () => void
}

export interface DiffCompactionState {
  status: 'running' | 'vacuuming' | 'done'
  /** Active session currently being scanned, or null when ready for the next session. */
  sessionId: string | null
  /** Last inspected entry position within `sessionId` (`-1` means before position 0). */
  pos: number
  /** Last fully completed session id, used to seek strictly newer session ids. */
  lastSessionId: string | null
  scanned: number
  compacted: number
  rawBytesSaved: number
  storedBytesSaved: number
}

function initialState(): DiffCompactionState {
  return {
    status: 'running',
    sessionId: null,
    pos: -1,
    lastSessionId: null,
    scanned: 0,
    compacted: 0,
    rawBytesSaved: 0,
    storedBytesSaved: 0,
  }
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Parses a stored `maintenance_state` JSON payload, resetting to initial state if malformed. */
export function parseDiffCompactionState(raw: string | null): DiffCompactionState {
  if (raw === null) return initialState()
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return initialState()
    }
    const obj = parsed as Record<string, unknown>
    const status = obj.status
    if (status !== 'running' && status !== 'vacuuming' && status !== 'done') {
      return initialState()
    }
    const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId : null
    const pos =
      typeof obj.pos === 'number' && Number.isSafeInteger(obj.pos) && obj.pos >= -1 ? obj.pos : -1
    const lastSessionId = typeof obj.lastSessionId === 'string' ? obj.lastSessionId : null
    return {
      status,
      sessionId,
      pos,
      lastSessionId,
      scanned: isNonNegativeInt(obj.scanned) ? obj.scanned : 0,
      compacted: isNonNegativeInt(obj.compacted) ? obj.compacted : 0,
      rawBytesSaved: isNonNegativeInt(obj.rawBytesSaved) ? obj.rawBytesSaved : 0,
      storedBytesSaved: isNonNegativeInt(obj.storedBytesSaved) ? obj.storedBytesSaved : 0,
    }
  } catch {
    return initialState()
  }
}

export interface KtgzBackfillState {
  status: 'running' | 'vacuuming' | 'done'
  /** Active session currently being scanned, or null when ready for the next session. */
  sessionId: string | null
  /** Active entry kind index within `BACKFILL_KINDS` (`0` tool, `1` thought, `2` agent). */
  kindIndex: number
  /** Last inspected entry position within `(sessionId, kind)` (`-1` means before position 0). */
  pos: number
  /** Last fully completed session id, used to seek strictly newer session ids. */
  lastSessionId: string | null
  scanned: number
  compressed: number
  storedBytesSaved: number
}

function initialKtgzBackfillState(): KtgzBackfillState {
  return {
    status: 'running',
    sessionId: null,
    kindIndex: 0,
    pos: -1,
    lastSessionId: null,
    scanned: 0,
    compressed: 0,
    storedBytesSaved: 0,
  }
}

/** Parses a stored `ktgz_backfill_v1` `maintenance_state` JSON payload, resetting if malformed. */
export function parseKtgzBackfillState(raw: string | null): KtgzBackfillState {
  if (raw === null) return initialKtgzBackfillState()
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return initialKtgzBackfillState()
    }
    const obj = parsed as Record<string, unknown>
    const status = obj.status
    if (status !== 'running' && status !== 'vacuuming' && status !== 'done') {
      return initialKtgzBackfillState()
    }
    const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId : null
    const kindIndex =
      typeof obj.kindIndex === 'number' &&
      Number.isSafeInteger(obj.kindIndex) &&
      obj.kindIndex >= 0 &&
      obj.kindIndex < BACKFILL_KINDS.length
        ? obj.kindIndex
        : 0
    const pos =
      typeof obj.pos === 'number' && Number.isSafeInteger(obj.pos) && obj.pos >= -1 ? obj.pos : -1
    const lastSessionId = typeof obj.lastSessionId === 'string' ? obj.lastSessionId : null
    return {
      status,
      sessionId,
      kindIndex,
      pos,
      lastSessionId,
      scanned: isNonNegativeInt(obj.scanned) ? obj.scanned : 0,
      compressed: isNonNegativeInt(obj.compressed) ? obj.compressed : 0,
      storedBytesSaved: isNonNegativeInt(obj.storedBytesSaved) ? obj.storedBytesSaved : 0,
    }
  } catch {
    return initialKtgzBackfillState()
  }
}

/**
 * Compacts eligible large edit diffs inside a raw decoded stored `entries.json` tool record.
 * Preserves all non-diff items (including stored media `blob` refs) untouched, skips deletes and
 * file creations, and independently verifies `applyReverseHunks(newText, hunks) === oldText`
 * before accepting each compacted item. Returns null when nothing changed.
 */
export function compactStoredToolEntry(
  decodedJson: string,
  options?: CompactDiffOptions,
): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(decodedJson)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  if (record.kind !== 'tool' || !Array.isArray(record.content) || record.content.length === 0) {
    return null
  }
  const toolKind = typeof record.toolKind === 'string' ? record.toolKind : undefined
  let changed = false
  const nextContent = record.content.map((item: unknown) => {
    if (!isToolContent(item) || item.type !== 'diff') return item
    const compacted = compactDiffItem(item, { ...options, toolKind })
    if (compacted === item) return item
    if (!isToolContent(compacted) || compacted.type !== 'diff') return item
    const hunks = hunksOfDiff(compacted)
    if (!hunks || item.oldText === null) return item
    const verified = applyReverseHunks(item.newText, hunks)
    if (!verified.ok || verified.text !== item.oldText) return item
    changed = true
    return compacted
  })
  if (!changed) return null
  return JSON.stringify({ ...record, content: nextContent })
}

function formatSavedBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

export class DiffCompactor {
  private timer: ReturnType<typeof setTimeout> | null = null
  private activeRun: Promise<void> | null = null
  private stopped = false

  constructor(
    private readonly db: ThreadDb,
    private readonly log: ThreadDbLog,
    private readonly options: DiffCompactorOptions = {},
  ) {}

  start(): void {
    if (this.stopped || !this.db.isWritable()) return
    const diffState = parseDiffCompactionState(
      this.db.maintenanceGet(DIFF_COMPACTION_STATE_KEY)?.value ?? null,
    )
    const ktgzState = parseKtgzBackfillState(
      this.db.maintenanceGet(KTGZ_BACKFILL_STATE_KEY)?.value ?? null,
    )
    if (diffState.status === 'done' && ktgzState.status === 'done') {
      this.options.onIdle?.()
      return
    }
    this.schedule(this.options.startDelayMs ?? DEFAULT_START_DELAY_MS)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  /** Re-schedules after database recovery replaced a corrupt file with an empty one. */
  recovered(): void {
    if (this.stopped) return
    this.schedule(0)
  }

  private schedule(ms: number): void {
    if (this.stopped) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.run()
    }, ms)
    this.timer.unref()
  }

  private run(): Promise<void> {
    if (this.stopped || !this.db.isWritable()) return Promise.resolve()
    if (this.activeRun) return this.activeRun
    const task = this.execute()
      .catch((error: unknown) => {
        if (this.stopped) return
        const reason = error instanceof Error ? error.message : String(error)
        this.log('warn', `Background diff compaction failed, will retry: ${reason}`)
        this.schedule(this.options.retryMs ?? DEFAULT_RETRY_MS)
      })
      .finally(() => {
        this.activeRun = null
      })
    this.activeRun = task
    return task
  }

  private async execute(): Promise<void> {
    if (this.stopped || !this.db.isWritable()) return
    const batchSize = Math.max(1, Math.floor(this.options.batchSize ?? DEFAULT_BATCH_SIZE))
    const vacuumPages = Math.max(1, Math.floor(this.options.vacuumPages ?? DEFAULT_VACUUM_PAGES))
    const minBytes = Math.max(
      0,
      Math.floor(this.options.compactOptions?.threshold ?? COMPACT_DIFF_THRESHOLD),
    )

    const diffDone = await this.executeDiffCompaction(batchSize, vacuumPages, minBytes)
    if (!diffDone || this.stopped || !this.db.isWritable()) return

    const ktgzDone = await this.executeKtgzBackfill(batchSize, vacuumPages)
    if (!ktgzDone || this.stopped || !this.db.isWritable()) return

    this.options.onIdle?.()
  }

  private async executeDiffCompaction(
    batchSize: number,
    vacuumPages: number,
    minBytes: number,
  ): Promise<boolean> {
    let state = parseDiffCompactionState(
      this.db.maintenanceGet(DIFF_COMPACTION_STATE_KEY)?.value ?? null,
    )
    if (state.status === 'done') return true

    let emptySessionsInSlice = 0
    while (!this.stopped && this.db.isWritable() && state.status === 'running') {
      if (state.sessionId === null) {
        const next = this.db.nextSessionIds(state.lastSessionId, 1)
        if (next.length === 0) {
          state = {
            ...state,
            status: state.compacted > 0 ? 'vacuuming' : 'done',
          }
          this.db.maintenanceSet(DIFF_COMPACTION_STATE_KEY, JSON.stringify(state))
          if (state.status === 'done') return true
          break
        }
        state = { ...state, sessionId: next[0]!, pos: -1 }
      }

      const activeSessionId = state.sessionId!
      let nextState = state
      const result = this.db.compactToolDiffBatch(
        activeSessionId,
        state.pos,
        batchSize,
        minBytes,
        (decoded) => compactStoredToolEntry(decoded, this.options.compactOptions),
        (batch) => {
          nextState = {
            ...state,
            sessionId: batch.doneSession ? null : activeSessionId,
            pos: batch.doneSession ? -1 : (batch.lastPos ?? state.pos),
            lastSessionId: batch.doneSession ? activeSessionId : state.lastSessionId,
            scanned: state.scanned + batch.scanned,
            compacted: state.compacted + batch.compacted,
            rawBytesSaved: state.rawBytesSaved + batch.rawBytesSaved,
            storedBytesSaved: state.storedBytesSaved + batch.storedBytesSaved,
          }
          if (batch.compacted > 0 || !batch.doneSession) {
            return { key: DIFF_COMPACTION_STATE_KEY, value: JSON.stringify(nextState) }
          }
          return null
        },
      )
      state = nextState

      if (result.compacted > 0) {
        this.db.reclaimPages(vacuumPages)
      }

      if (result.scanned > 0) {
        emptySessionsInSlice = 0
        await this.rest()
      } else {
        emptySessionsInSlice++
        if (emptySessionsInSlice >= MAX_EMPTY_SESSIONS_PER_SLICE) {
          emptySessionsInSlice = 0
          this.db.maintenanceSet(DIFF_COMPACTION_STATE_KEY, JSON.stringify(state))
          await this.rest()
        }
      }
    }

    while (!this.stopped && this.db.isWritable() && state.status === 'vacuuming') {
      const { autoVacuum, before, after } = this.db.reclaimPages(vacuumPages)
      if (autoVacuum !== 2 || after === 0 || after >= before) {
        this.db.checkpointPassive()
        state = { ...state, status: 'done' }
        this.db.maintenanceSet(DIFF_COMPACTION_STATE_KEY, JSON.stringify(state))
        if (state.compacted > 0) {
          this.log(
            'info',
            `Compacted ${state.compacted} legacy edit diff(s) (saved ${formatSavedBytes(state.rawBytesSaved)} raw, ${formatSavedBytes(state.storedBytesSaved)} stored)`,
          )
        }
        return true
      }
      await this.rest()
    }

    return state.status === 'done'
  }

  private async executeKtgzBackfill(batchSize: number, vacuumPages: number): Promise<boolean> {
    let state = parseKtgzBackfillState(
      this.db.maintenanceGet(KTGZ_BACKFILL_STATE_KEY)?.value ?? null,
    )
    if (state.status === 'done') return true

    let emptyStepsInSlice = 0
    while (!this.stopped && this.db.isWritable() && state.status === 'running') {
      if (state.sessionId === null) {
        const next = this.db.nextSessionIds(state.lastSessionId, 1)
        if (next.length === 0) {
          state = {
            ...state,
            status: state.compressed > 0 ? 'vacuuming' : 'done',
          }
          this.db.maintenanceSet(KTGZ_BACKFILL_STATE_KEY, JSON.stringify(state))
          if (state.status === 'done') return true
          break
        }
        state = { ...state, sessionId: next[0]!, kindIndex: 0, pos: -1 }
      }

      const activeSessionId = state.sessionId!
      const kind = BACKFILL_KINDS[state.kindIndex] ?? 'tool'
      let nextState = state
      const result = this.db.backfillKtgzBatch(
        activeSessionId,
        kind,
        state.pos,
        batchSize,
        (batch) => {
          const nextKindIndex = state.kindIndex + 1
          const doneSession = batch.doneKind && nextKindIndex >= BACKFILL_KINDS.length
          nextState = {
            ...state,
            sessionId: doneSession ? null : activeSessionId,
            kindIndex: batch.doneKind ? (doneSession ? 0 : nextKindIndex) : state.kindIndex,
            pos: batch.doneKind ? -1 : (batch.lastPos ?? state.pos),
            lastSessionId: doneSession ? activeSessionId : state.lastSessionId,
            scanned: state.scanned + batch.scanned,
            compressed: state.compressed + batch.compressed,
            storedBytesSaved: state.storedBytesSaved + batch.storedBytesSaved,
          }
          if (batch.compressed > 0 || !batch.doneKind) {
            return { key: KTGZ_BACKFILL_STATE_KEY, value: JSON.stringify(nextState) }
          }
          return null
        },
      )
      state = nextState

      if (result.compressed > 0) {
        this.db.reclaimPages(vacuumPages)
      }

      if (result.scanned > 0) {
        emptyStepsInSlice = 0
        await this.rest()
      } else {
        emptyStepsInSlice++
        if (emptyStepsInSlice >= MAX_EMPTY_SESSIONS_PER_SLICE) {
          emptyStepsInSlice = 0
          this.db.maintenanceSet(KTGZ_BACKFILL_STATE_KEY, JSON.stringify(state))
          await this.rest()
        }
      }
    }

    while (!this.stopped && this.db.isWritable() && state.status === 'vacuuming') {
      const { autoVacuum, before, after } = this.db.reclaimPages(vacuumPages)
      if (autoVacuum !== 2 || after === 0 || after >= before) {
        this.db.checkpointPassive()
        state = { ...state, status: 'done' }
        this.db.maintenanceSet(KTGZ_BACKFILL_STATE_KEY, JSON.stringify(state))
        if (state.compressed > 0) {
          this.log(
            'info',
            `Backfilled KTGZ compression for ${state.compressed} legacy entry(ies) (saved ${formatSavedBytes(state.storedBytesSaved)} stored)`,
          )
        }
        return true
      }
      await this.rest()
    }

    return state.status === 'done'
  }

  private rest(): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, this.options.sliceRestMs ?? DEFAULT_SLICE_REST_MS).unref()
    })
  }
}
