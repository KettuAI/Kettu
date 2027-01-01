import { useEffect } from 'react'
import { create } from 'zustand'
import { measureSnapshotApply as timeSnap, recordPatchFlush } from '@renderer/lib/perf-spans'
import {
  cleanupSettledCardDrafts,
  pruneThreadCardDrafts,
} from '@renderer/features/session/composer/card-draft-sync'
import {
  applyPatches,
  coalescePatches,
  hasToolDigest,
  insertEntriesBefore,
  isOptimisticSendingId,
  isValidEntryId,
  prependEntries,
  replacePrefixBefore,
  sameEpoch,
  threadFromSnapshot,
  UnknownEntryError,
  type ContentRef,
  type OlderPage,
  type PageWindow,
  type Patch,
  type PatchBatch,
  type PlanEntry,
  type SessionSnapshot,
  type SessionStatus,
  type ThreadEntry,
  type ThreadState,
  type UserContent,
} from '@shared/thread'
import { finishedThought, type ThoughtEntry } from '@shared/thought-auto-translate'
import {
  advanceWritingActivity,
  isWritingStalled,
  syncWritingActivitySnapshot,
  writingEntryId,
  writingStallDelayMs,
  type WritingActivity,
} from '@shared/turn-phase'
import { errorCode, errorMessage, host, sessionHost } from '@renderer/lib/host'
import { useWebHostStore } from '@renderer/stores/web-host'
import { invalidateFilePreviewCache } from '@renderer/features/files/file-hover-cache'
import {
  expireForbiddenMedia,
  invalidateMediaForSession,
  invalidateMediaPaths,
  markSessionMediaStale,
  recheckStaleMedia,
} from '@renderer/features/session/media/grants'
import { toolFileChange } from '@renderer/features/session/media/tool-changes'
import { forgetOutline, invalidateOutlines } from '@renderer/features/session/outline/outline-cache'
import { forgetReadingPosition } from '@renderer/features/session/reading-position'
import { shareSignatureSlot } from '@renderer/features/session/thread-items'
import { KeepTrying, timedOut } from '@renderer/lib/keep-trying'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { sessionFolder } from '@renderer/lib/session-folder'
import {
  flushFrame,
  flushWhenFree,
  registerThreadFrameFlush,
  scheduleFrameFlush,
  type ThreadFlushMode,
} from './frame-batch'
import { useSessionsStore } from './sessions'
import { reconcilePendingSwitch } from './agent-switch'
import {
  KEEP_OBSERVED_DESKTOP,
  KEEP_OBSERVED_WEB,
  KEEP_WATCHED_DESKTOP,
  KEEP_WATCHED_WEB,
  MAX_KEEP_OBSERVED_DESKTOP,
  MAX_KEEP_OBSERVED_WEB,
  MAX_KEEP_WATCHED_DESKTOP,
  pickObservedDrops,
} from './thread-watch'
import { createThreadPrefetcher } from './thread-prefetch'
import { trimBackgroundReplica } from './thread-trim'
import { translateFinishedThought, useThoughtTranslationsStore } from './thought-translations'
import { clearSessionContext } from './usage'

// The renderer's replicas of the sessions it shows. Each starts from a snapshot of the latest
// page of the thread, takes older pages as the thread scrolls back, and applies patch batches in
// sequence order; a gap or a patch for an unknown entry refetches a snapshot.

export type HistoryGapDirection = 'after' | 'before'

/**
 * An unloaded span of history between a jumped-to earlier window and the live tail of a thread.
 * `beforeEntryId` is the first entry of the live tail right after the gap; entries loaded on
 * demand insert immediately before it until `from` reaches `before` and the gap closes.
 */
export interface HistoryGap {
  /** Inclusive cursor for the next unloaded entry after the jumped window. */
  from: number
  /** Exclusive cursor for the first entry of the live tail after the gap. */
  before: number
  /** Entry ID of the first entry in the live tail immediately after the gap. */
  beforeEntryId: string
  loading: boolean
  failure: {
    message: string
    direction: HistoryGapDirection
    count: number
    retryAt: number
  } | null
}

export interface JumpLoadResult {
  ok: boolean
  /** Present when loading failed with a host/network error; omitted when superseded or absent. */
  error?: string
}

export interface Replica {
  state: ThreadState | null // null until the first snapshot arrives
  seq: number
  /** The start of the host that counts `seq`; absent from older hosts. */
  epoch?: string
  status: 'loading' | 'ready' | 'error'
  error: string | null
  /** The cursor for the page before the loaded ones, or null once the thread's start is loaded. */
  older: number | null
  loadingOlder: boolean
  /**
   * The last older page's failure, until a page arrives: its error, how many failed in a row, and
   * when scrolling may ask again (`performance.now()` time).
   */
  olderFailure: { message: string; count: number; retryAt: number } | null
  /** Unloaded middle history between an earlier jumped window and the live tail, or null. */
  gap: HistoryGap | null
  /** The latest plan when it lies before the loaded pages. */
  plan: PlanEntry | null
  /**
   * True when the active streaming reply has gone silent without new prose (>= 6 s) or was
   * interleaved by a `plan` update, so the UI smoothly yields the turn mark to `TurnStatus`.
   */
  writingStalled: boolean
  /** Milliseconds to add to the host's times to read them on this computer's clock. */
  clockOffset?: number
}

const EMPTY: Omit<Replica, 'status'> = {
  state: null,
  seq: 0,
  error: null,
  older: null,
  loadingOlder: false,
  olderFailure: null,
  gap: null,
  plan: null,
  writingStalled: false,
}

// Scrolling asks again for an older page that failed only after 2 s, doubling to a minute.
const OLDER_RETRY_MS = 2000
const OLDER_RETRY_MAX_MS = 60_000
// Matches backend PAGE_LIMIT for close-prepend heuristics and bounded legacy chunking.
const JUMP_STEP_LIMIT = 500
// Bounded lookahead used when falling back to `sessions.page` against older remote hosts.
const LEGACY_WINDOW_LOOKAHEAD = 120
// Maximum sparse empty steps during legacy-host gap advancement before stopping.
const LEGACY_GAP_EMPTY_STEPS = 8

interface ThreadsStore {
  replicas: Record<string, Replica>
}

export const useThreadsStore = create<ThreadsStore>()(() => ({ replicas: {} }))

export const MAX_BACKGROUND_REPLICA_ENTRIES = 1_000
const isWebClient = (): boolean =>
  typeof window !== 'undefined' &&
  (window as { kettu?: { client?: string } }).kettu?.client === 'web'
const keepWatchedLimit = (): number => (isWebClient() ? KEEP_WATCHED_WEB : KEEP_WATCHED_DESKTOP)
const observedLimits = () =>
  isWebClient()
    ? { soft: KEEP_OBSERVED_WEB, hard: MAX_KEEP_OBSERVED_WEB }
    : { soft: KEEP_OBSERVED_DESKTOP, hard: MAX_KEEP_OBSERVED_DESKTOP }

const watched: string[] = [] // most recent last
const observed: string[] = [] // secondary card observers, disjoint from `watched`
const rewatches = new KeepTrying()
// The sessions the split shows, folded panes included; they stay watched however many there are.
let pinned: string[] = []
let pinnedSet = new Set<string>()
// Ref-counted on-screen non-layout viewers (e.g., floating preview chat, sub-agent cards, Home
// detail) so their watched replicas stay frame-eligible without pinning them in LRU eviction.
const liveViewers = new Map<string, number>()
// Sessions whose queued patches must flush on the next animation frame (urgent transitions or newly focused).
const urgentSessions = new Set<string>()
// Until the layout reports its sessions, every replica counts as shown.
let layoutKnown = false
/**
 * 未在任何分屏展示的后台会话补丁走低频定时器合批提交，而非每 16ms 刷新全局 Store，
 * 避免后台多个 Agent 同时输出时以 60Hz 触发全量 Zustand selector 重算与主线程抖动。
 * 状态跃迁、权限请求或用户切回该会话时会立刻转入帧通道冲刷，保证交互零延迟。
 */
export const BACKGROUND_FLUSH_MS = 300
let backgroundTimer: ReturnType<typeof setTimeout> | null = null
const pending = new Map<string, PatchBatch[]>() // batches that arrived before their snapshot
const pendingOverflow = new Set<string>()
interface SnapshotInFlight {
  gen: number
  run: Promise<void>
}
const snapshotsInFlight = new Map<string, SnapshotInFlight>()
const pagesInFlight = new Map<string, Promise<boolean>>()
const gapInFlight = new Map<string, Promise<boolean>>()
const entriesInFlight = new Map<string, Promise<void>>()
// Hosts that answered `sessions.pageWindow` with `unknown_method` on the current connection.
const legacyPageWindowHosts = new Set<string>()
// Monotonic per-session window epoch bumped whenever a jump, collapse, snapshot, or reset alters
// the replica's window structure so stale page/gap responses never apply out of order.
let nextOpSeq = 0
const windowEpochs = new Map<string, number>()
const jumpTokens = new Map<string, number>()

function ensureWindowEpoch(sessionId: string): number {
  const existing = windowEpochs.get(sessionId)
  if (existing !== undefined) return existing
  const epoch = ++nextOpSeq
  windowEpochs.set(sessionId, epoch)
  return epoch
}

function bumpWindowEpoch(sessionId: string): number {
  const epoch = ++nextOpSeq
  windowEpochs.set(sessionId, epoch)
  pagesInFlight.delete(sessionId)
  gapInFlight.delete(sessionId)
  return epoch
}
/** Exact `(entryId, older)` page cursors observed during `loadOlder`, enabling lossless tail trimming. */
interface PageBoundary {
  entryId: string
  older: number
}
const pageBoundaries = new Map<string, PageBoundary[]>()
// Monotonic per-session generation invalidated on eviction/forget/rewatch so stale snapshots or
// pages from an earlier lifecycle never resurrect an unwatched replica or overwrite a newer one.
let nextReplicaGen = 0
const replicaGens = new Map<string, number>()

function ensureReplicaGen(sessionId: string): number {
  const existing = replicaGens.get(sessionId)
  if (existing !== undefined) return existing
  const gen = ++nextReplicaGen
  replicaGens.set(sessionId, gen)
  return gen
}

function bumpReplicaGen(sessionId: string): number {
  const gen = ++nextReplicaGen
  replicaGens.set(sessionId, gen)
  return gen
}

function isCurrentReplicaGen(sessionId: string, gen: number): boolean {
  return replicaGens.get(sessionId) === gen
}

function currentSnapshotInFlight(sessionId: string): Promise<void> | undefined {
  const inFlight = snapshotsInFlight.get(sessionId)
  if (!inFlight) return undefined
  return isCurrentReplicaGen(sessionId, inFlight.gen) ? inFlight.run : undefined
}

function clearInFlightEntries(sessionId: string): void {
  if (entriesInFlight.size === 0) return
  const prefix = `${sessionId}\0`
  for (const key of entriesInFlight.keys()) {
    if (key.startsWith(prefix)) entriesInFlight.delete(key)
  }
}

function invalidateReplica(sessionId: string): void {
  replicaGens.delete(sessionId)
  snapshotsInFlight.delete(sessionId)
  pagesInFlight.delete(sessionId)
  gapInFlight.delete(sessionId)
  windowEpochs.delete(sessionId)
  jumpTokens.delete(sessionId)
  pageBoundaries.delete(sessionId)
  clearInFlightEntries(sessionId)
}
// The starts of its host a session's snapshots have left behind, whose patches may still arrive.
const endedEpochs = new Map<string, Set<string>>()

function isEndedEpoch({ sessionId, epoch }: PatchBatch): boolean {
  return epoch !== undefined && endedEpochs.get(sessionId)?.has(epoch) === true
}

function noteEpoch(sessionId: string, previous: string | undefined, next: string | undefined) {
  if (previous === undefined || next === undefined || previous === next) return
  const ended = endedEpochs.get(sessionId) ?? new Set()
  endedEpochs.set(sessionId, ended.add(previous))
}

// Entries added live, with when they arrived; they animate in once, on their first render.
const fresh = new Map<string, Map<string, number>>()
const FRESH_FOR_MS = 1000
// Ephemeral prose-activity tracker for active streaming replies, driven by one shared lazy timer.
const writingActivities = new Map<string, WritingActivity>()
let writingStallTimer: ReturnType<typeof setTimeout> | null = null
let writingStallDueAt = Infinity

function clearWritingStallTimer(): void {
  if (writingStallTimer !== null) {
    clearTimeout(writingStallTimer)
    writingStallTimer = null
  }
  writingStallDueAt = Infinity
}

function setWritingActivity(
  sessionId: string,
  activity: WritingActivity | null,
  now: number,
): boolean {
  if (activity) {
    writingActivities.set(sessionId, activity)
    return isWritingStalled(activity, now)
  }
  writingActivities.delete(sessionId)
  return false
}

function scheduleWritingStallCheck(now = performance.now()): void {
  if (writingActivities.size === 0 || isPageHidden()) {
    clearWritingStallTimer()
    return
  }
  const { replicas } = useThreadsStore.getState()
  let minDelay = Infinity
  for (const [sessionId, activity] of writingActivities) {
    const replica = replicas[sessionId]
    if (!replica?.state) {
      writingActivities.delete(sessionId)
      continue
    }
    if (replica.writingStalled) continue
    const delay = writingStallDelayMs(activity, now)
    if (delay === null) continue
    if (delay < minDelay) minDelay = delay
  }
  if (!Number.isFinite(minDelay)) {
    clearWritingStallTimer()
    return
  }
  const timeoutMs = minDelay === 0 ? 0 : Math.ceil(minDelay) + 5
  const dueAt = now + timeoutMs
  // Keep an existing earlier timer so high-frequency streaming chunks never churn setTimeout.
  if (writingStallTimer !== null && writingStallDueAt <= dueAt) return
  clearWritingStallTimer()
  writingStallDueAt = dueAt
  writingStallTimer = setTimeout(() => {
    writingStallTimer = null
    writingStallDueAt = Infinity
    sweepWritingStalls()
  }, timeoutMs)
}

function sweepWritingStalls(now = performance.now()): void {
  if (writingActivities.size === 0) {
    clearWritingStallTimer()
    return
  }
  const { replicas } = useThreadsStore.getState()
  let next: Record<string, Replica> | null = null
  for (const [sessionId, activity] of writingActivities) {
    const replica = replicas[sessionId]
    if (!replica?.state) {
      writingActivities.delete(sessionId)
      continue
    }
    if (!replica.writingStalled && isWritingStalled(activity, now)) {
      next ??= { ...replicas }
      next[sessionId] = { ...replica, writingStalled: true }
    }
  }
  if (next) useThreadsStore.setState({ replicas: next })
  scheduleWritingStallCheck(now)
}

subscribePageVisibility((hidden) => {
  if (hidden) clearWritingStallTimer()
  else sweepWritingStalls()
})

type UserEntry = Extract<ThreadEntry, { kind: 'user' }>

/** A message sent from this window that the host has not put in the thread yet. */
interface Sending {
  entry: UserEntry
  sentAt: number
  /** The thread's last real entry when it was sent, if the replica was loaded. */
  after: string | null
  /** True when the replica was loaded and held no real entries yet at send time. */
  empty: boolean
  /** The suggestion cleared optimistically when this send started, for failure rollback. */
  clearedSuggestion: string | null
  /** True once the host updates suggestion or leaves idle, preventing stale rollback. */
  suggestionSuperseded: boolean
}
const sending = new Map<string, Sending[]>()
let sendingCount = 0

/** An in-flight send without an optimistic entry (such as an agent switch) that hides the old suggestion. */
interface SuggestionHold {
  clearedSuggestion: string | null
  superseded: boolean
}
const suggestionHolds = new Map<string, Set<SuggestionHold>>()
// How far before the send a stored message's host time may lie and still be the send's own.
const ECHO_SKEW_MS = 10_000
let queue: PatchBatch[] = []
/**
 * Each session's last batch in `queue`, which the session's next batch joins: a hidden window runs
 * no frames, so without it the queue would grow with every batch for as long as it stays hidden.
 */
const queuedLast = new Map<string, PatchBatch>()
/** Sessions whose queued patches were dropped for a snapshot, read once a frame runs. */
const resync = new Set<string>()
/** How many patches of one session wait for a frame before they give way to a snapshot. */
const MAX_QUEUED_PATCHES = 1_000
/** Cap on distinct queued batches across sessions while frames are paused (e.g., background tabs). */
const MAX_QUEUED_BATCHES = 256
/** Cap on buffered batches waiting behind an in-flight snapshot for one session. */
const MAX_PENDING_BATCHES = 128

/**
 * Whether an entry arrived live in the last second rather than from a snapshot or a history
 * replay. It is a time window rather than a one-time flag so StrictMode's double render and a
 * remount agree.
 */
export function isFresh(sessionId: string, entryId: string): boolean {
  const at = fresh.get(sessionId)?.get(entryId)
  return at !== undefined && performance.now() - at < FRESH_FOR_MS
}

let openFailed: ((sessionId: string, error: unknown) => unknown) | null = null

/** Hears of each session that did not open, whose own view shows the error meanwhile. */
export function registerOpenFailed(heard: (sessionId: string, error: unknown) => unknown): void {
  openFailed = heard
}

function setReplica(sessionId: string, replica: Replica): void {
  useThreadsStore.setState((s) => ({ replicas: { ...s.replicas, [sessionId]: replica } }))
}

function fetchSnapshot(
  sessionId: string,
  method: 'sessions.open' | 'sessions.snapshot',
  preserveGap = false,
  // Told how it failed, for a caller that tries again; the replica says so either way.
  failed?: (error: unknown) => void,
  silent?: () => boolean,
): Promise<void> {
  const gen = ensureReplicaGen(sessionId)
  const existing = snapshotsInFlight.get(sessionId)
  if (existing && existing.gen === gen) return existing.run
  const current = useThreadsStore.getState().replicas[sessionId]
  // A replica that holds older pages keeps them up to a bounded window; when a jumped prefix
  // sits behind a history gap, only resync the live tail starting at `gap.before` so a resync
  // never requests the entire intervening history.
  let request: Promise<SessionSnapshot>
  if (method === 'sessions.snapshot' && current?.state) {
    if (current.gap !== null) {
      request = host(method, { sessionId, from: current.gap.before })
    } else if (current.state.order.length <= MAX_BACKGROUND_REPLICA_ENTRIES * 2) {
      request = host(method, { sessionId, from: current.older ?? 0 })
    } else {
      request = host(method, { sessionId })
    }
  } else {
    request = host(method, { sessionId })
  }
  const entry: SnapshotInFlight = { gen, run: Promise.resolve() }
  const clear = (): void => {
    if (snapshotsInFlight.get(sessionId) === entry) snapshotsInFlight.delete(sessionId)
  }
  const t0 = performance.now()
  const run = request
    .then((snapshot) => {
      clear()
      if (!isCurrentReplicaGen(sessionId, gen)) return
      timeSnap(sessionId, t0, () => receiveSnapshot(sessionId, snapshot, gen, preserveGap))
    })
    .catch((error: unknown) => {
      clear()
      if (!isCurrentReplicaGen(sessionId, gen)) return
      if (silent?.()) {
        prefetcher.forget(sessionId)
        invalidateReplica(sessionId)
        void host('sessions.unwatch', { sessionId }).catch(() => {})
        clearSessionBuffers(sessionId)
        return
      }
      const latest = useThreadsStore.getState().replicas[sessionId]
      setReplica(sessionId, {
        ...EMPTY,
        ...latest,
        loadingOlder: false,
        status: 'error',
        error: errorMessage(error),
      })
      openFailed?.(sessionId, error)
      failed?.(error)
    })
    .finally(clear)
  entry.run = run
  snapshotsInFlight.set(sessionId, entry)
  return run
}

/** The first seq a batch covers: its own, or the first of those it merges. */
function firstSeq(batch: PatchBatch): number {
  return batch.from ?? batch.seq
}

// A smaller gap is the request's own delay or ordinary drift; correcting for it would only make the
// turn's clocks step each time a session is opened.
const CLOCK_SKEW_MS = 2000

function clockOffsetOf(snapshot: SessionSnapshot): number {
  if (snapshot.hostNow === undefined) return 0
  const offset = Date.now() - snapshot.hostNow
  return Math.abs(offset) < CLOCK_SKEW_MS ? 0 : offset
}

function receiveSnapshot(
  sessionId: string,
  snapshot: SessionSnapshot,
  gen: number,
  preserveGap = false,
): void {
  const previous = useThreadsStore.getState().replicas[sessionId]
  noteEpoch(sessionId, previous?.epoch, snapshot.epoch)
  pageBoundaries.delete(sessionId)
  bumpWindowEpoch(sessionId)
  let state = threadFromSnapshot(snapshot)
  let older = snapshot.older
  let gap: HistoryGap | null = null
  if (
    preserveGap &&
    previous?.state &&
    previous.gap &&
    snapshot.older === previous.gap.before &&
    snapshot.entries[0]?.id === previous.gap.beforeEntryId
  ) {
    const prevTailIdx = previous.state.order.indexOf(previous.gap.beforeEntryId)
    if (prevTailIdx > 0) {
      const prefixEntries: ThreadEntry[] = []
      for (let i = 0; i < prevTailIdx; i++) {
        const entry = previous.state.byId[previous.state.order[i]!]
        if (entry) prefixEntries.push(entry)
      }
      if (prefixEntries.length > 0) {
        state = prependEntries(state, prefixEntries)
        older = previous.older
        gap = { ...previous.gap, loading: false, failure: null }
      }
    }
  }
  let seq = snapshot.seq
  const now = performance.now()
  let activity = syncWritingActivitySnapshot(writingActivities.get(sessionId), state, now)
  const overflowed = pendingOverflow.delete(sessionId)
  const buffered = (pending.get(sessionId) ?? [])
    .filter((batch) => sameEpoch(batch, snapshot))
    .sort((a, b) => a.seq - b.seq)
  pending.delete(sessionId)
  const partial = older !== null || gap !== null
  for (const batch of buffered) {
    if (batch.seq <= seq) continue
    if (firstSeq(batch) !== seq + 1) break
    const prevState = state
    state = applyPatches(state, batch.patches, { partial })
    if (batch.patches.some((patch) => patch.op === 'thread.reset')) {
      older = null
      gap = null
    } else if (gap && !(gap.beforeEntryId in state.byId)) {
      gap = null
    }
    activity = advanceWritingActivity(activity, prevState, state, batch.patches, now)
    seq = batch.seq
  }
  if (sending.has(sessionId) || suggestionHolds.has(sessionId)) {
    markSupersededFromSnapshot(sessionId, state)
  }
  if (sending.has(sessionId)) state = settleSnapshot(sessionId, state)
  if (suggestionHolds.has(sessionId)) state = withClearedSuggestion(state)
  if (activity && writingEntryId(state) !== activity.entryId) activity = null
  const writingStalled = setWritingActivity(sessionId, activity, now)
  setReplica(sessionId, {
    state,
    seq,
    epoch: snapshot.epoch,
    status: 'ready',
    error: null,
    older,
    loadingOlder: false,
    olderFailure: null,
    gap,
    plan: snapshot.plan,
    writingStalled,
    clockOffset: clockOffsetOf(snapshot),
  })
  reconcilePendingSwitch(sessionId, state.session)
  // The snapshot does not say which tools finished since this window last followed the thread.
  const advanced = seq > (previous?.seq ?? 0) || previous?.epoch !== snapshot.epoch
  if (previous?.state ? advanced : isTurnRunning(state.session)) {
    markSessionMediaStale(sessionId, mediaFolders(sessionId, state))
    if (!isTurnRunning(state.session)) recheckStaleMedia()
  }
  if (gap === null) {
    pruneThreadCardDrafts(sessionId, state)
  }
  scheduleWritingStallCheck(now)
  if (overflowed) {
    queueMicrotask(() => {
      if (
        isCurrentReplicaGen(sessionId, gen) &&
        useThreadsStore.getState().replicas[sessionId]?.state
      ) {
        void fetchSnapshot(sessionId, 'sessions.snapshot', true)
      }
    })
  }
}

/**
 * Whether applying `patches` to `state` is guaranteed not to change entry order or any entry's
 * structural signature character, so the cached signature slot can be reused in O(1).
 */
function preservesSignature(state: ThreadState, patches: readonly Patch[]): boolean {
  for (const patch of patches) {
    if (patch.op === 'entry.appendText' || patch.op === 'session.update') continue
    if (patch.op === 'entry.appendOutput') {
      const entry = state.byId[patch.id]
      if (!entry || (entry.kind === 'tool' && entry.status !== 'completed')) continue
    }
    return false
  }
  return true
}

function clearBackgroundTimer(): void {
  if (backgroundTimer !== null) {
    clearTimeout(backgroundTimer)
    backgroundTimer = null
  }
}

function ensureBackgroundTimer(): void {
  if (backgroundTimer !== null || isPageHidden() || typeof requestAnimationFrame !== 'function') {
    return
  }
  backgroundTimer = setTimeout(() => {
    backgroundTimer = null
    flushWhenFree('all')
  }, BACKGROUND_FLUSH_MS)
}

function isFrameEligibleSession(sessionId: string): boolean {
  return (
    !layoutKnown ||
    pinnedSet.has(sessionId) ||
    liveViewers.has(sessionId) ||
    urgentSessions.has(sessionId)
  )
}

/**
 * Registers an on-screen non-layout viewer for `sessionId` so its thread patches flush on
 * animation frames instead of the 300ms background timer. Returns an idempotent cleanup callback.
 */
export function registerLiveViewer(sessionId: string): () => void {
  const prev = liveViewers.get(sessionId) ?? 0
  liveViewers.set(sessionId, prev + 1)
  if (prev === 0 && (queuedLast.has(sessionId) || resync.has(sessionId))) {
    scheduleFrameFlush()
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const count = liveViewers.get(sessionId) ?? 0
    if (count <= 1) liveViewers.delete(sessionId)
    else liveViewers.set(sessionId, count - 1)
  }
}

/** Keeps `sessionId` frame-eligible while a visible non-layout component renders its replica. */
export function useLiveSessionViewer(sessionId: string | null | undefined): void {
  useEffect(() => {
    if (!sessionId) return
    return registerLiveViewer(sessionId)
  }, [sessionId])
}

function flush(mode: ThreadFlushMode = 'all'): void {
  if (mode === 'all') clearBackgroundTimer()
  if (queue.length === 0 && resync.size === 0) {
    clearBackgroundTimer()
    return
  }

  let batches: PatchBatch[]
  let resynced: string[]
  if (mode === 'all') {
    batches = queue
    queue = []
    queuedLast.clear()
    resynced = [...resync]
    resync.clear()
    urgentSessions.clear()
  } else {
    batches = []
    const remainingQueue: PatchBatch[] = []
    for (const batch of queue) {
      if (isFrameEligibleSession(batch.sessionId)) {
        batches.push(batch)
        queuedLast.delete(batch.sessionId)
        urgentSessions.delete(batch.sessionId)
      } else {
        remainingQueue.push(batch)
      }
    }
    queue = remainingQueue

    resynced = []
    for (const sessionId of resync) {
      if (isFrameEligibleSession(sessionId)) {
        resynced.push(sessionId)
        resync.delete(sessionId)
        urgentSessions.delete(sessionId)
      }
    }

    if (queue.length === 0 && resync.size === 0) clearBackgroundTimer()
    else ensureBackgroundTimer()

    if (batches.length === 0 && resynced.length === 0) return
  }
  const { replicas } = useThreadsStore.getState()
  const now = performance.now()
  let next: Record<string, Replica> | null = null
  const refetch = new Set<string>()
  const finished = new Map<string, ThoughtEntry>()

  for (const batch of batches) {
    const replica = (next ?? replicas)[batch.sessionId]
    const inFlight = currentSnapshotInFlight(batch.sessionId)
    if (!replica && !inFlight) continue
    if (!replica?.state || inFlight) {
      if (pendingOverflow.has(batch.sessionId)) continue
      const list = pending.get(batch.sessionId) ?? []
      if (list.length >= MAX_PENDING_BATCHES) {
        pending.delete(batch.sessionId)
        pendingOverflow.add(batch.sessionId)
        continue
      }
      list.push(batch)
      pending.set(batch.sessionId, list)
      continue
    }
    if (isEndedEpoch(batch)) continue
    const same = sameEpoch(batch, replica)
    if (same && batch.seq <= replica.seq) continue
    if (!same || firstSeq(batch) !== replica.seq + 1) {
      refetch.add(batch.sessionId)
      continue
    }
    try {
      const prevState = replica.state
      const live = prevState.session.status !== 'starting'
      const resets = batch.patches.some((patch) => patch.op === 'thread.reset')
      if (sending.has(batch.sessionId) || suggestionHolds.has(batch.sessionId)) {
        markSupersededFromPatches(batch.sessionId, batch.patches)
      }
      const hadSending = sending.has(batch.sessionId)
      let state = applyPatches(prevState, batch.patches, {
        partial: replica.older !== null || replica.gap !== null,
      })
      let nextOlder = replica.older
      let nextGap = replica.gap
      if (resets) {
        pageBoundaries.delete(batch.sessionId)
        bumpWindowEpoch(batch.sessionId)
        nextOlder = null
        nextGap = null
        if (hadSending) state = settleSnapshot(batch.sessionId, state)
        if (suggestionHolds.has(batch.sessionId)) state = withClearedSuggestion(state)
      } else {
        if (
          pageBoundaries.has(batch.sessionId) &&
          batch.patches.some((patch) => patch.op === 'thread.truncate')
        ) {
          const kept = pageBoundaries
            .get(batch.sessionId)!
            .filter((boundary) => boundary.entryId in state.byId)
          if (kept.length > 0) pageBoundaries.set(batch.sessionId, kept)
          else pageBoundaries.delete(batch.sessionId)
        }
        if (nextGap && !(nextGap.beforeEntryId in state.byId)) {
          bumpWindowEpoch(batch.sessionId)
          nextGap = null
        }
        const matched = matchBatchEchoes(batch)
        if (live) markFresh(batch, matched.entries)
        if (hadSending) {
          state = applySettledSending(batch.sessionId, state, matched, batch.patches)
        } else {
          if (preservesSignature(prevState, batch.patches)) {
            shareSignatureSlot(prevState, state)
          }
          if (suggestionHolds.has(batch.sessionId)) {
            state = withClearedSuggestion(state)
          }
        }
      }
      const activity = advanceWritingActivity(
        writingActivities.get(batch.sessionId),
        prevState,
        state,
        batch.patches,
        now,
      )
      const writingStalled = setWritingActivity(batch.sessionId, activity, now)
      const thought = finishedThought(prevState, state, batch.patches)
      if (thought) finished.set(batch.sessionId, thought)
      next ??= { ...replicas }
      next[batch.sessionId] = {
        ...replica,
        state,
        seq: batch.seq,
        older: nextOlder,
        gap: nextGap,
        writingStalled,
      }
      noteMediaChanges(batch.sessionId, prevState, state, batch.patches)
      cleanupSettledCardDrafts(batch.sessionId, prevState, state, batch.patches, resets)
      reconcilePendingSwitch(batch.sessionId, state.session)
    } catch (error) {
      if (!(error instanceof UnknownEntryError)) console.error(error)
      refetch.add(batch.sessionId)
    }
  }

  if (next) useThreadsStore.setState({ replicas: next })
  if (batches.length > 0) recordPatchFlush(batches, performance.now() - now, refetch.size)
  for (const [sessionId, thought] of finished) translateFinishedThought(sessionId, thought)
  scheduleWritingStallCheck(now)
  for (const sessionId of resynced) {
    const gen = replicaGens.get(sessionId)
    if (gen === undefined) continue
    const hasState = () =>
      isCurrentReplicaGen(sessionId, gen) &&
      Boolean(useThreadsStore.getState().replicas[sessionId]?.state)
    const inFlight = currentSnapshotInFlight(sessionId)
    if (inFlight) {
      // That snapshot may predate the dropped patches.
      void inFlight.then(() => {
        if (hasState()) void fetchSnapshot(sessionId, 'sessions.snapshot', true)
      })
    } else if (hasState()) {
      refetch.add(sessionId)
    }
  }
  for (const sessionId of refetch) {
    if (replicaGens.has(sessionId)) void fetchSnapshot(sessionId, 'sessions.snapshot', true)
  }
}

registerThreadFrameFlush(flush)

/** Whether the agent is at work, so what its tools changed is checked once its turn ends. */
function isTurnRunning({ status, waitingBackground }: ThreadState['session']): boolean {
  return status === 'awaiting_permission' || (status === 'running' && !waitingBackground)
}

/** The folders a session's media is asked for by: its worktree's, and its project's. */
function mediaFolders(sessionId: string, state: ThreadState): string[] {
  const summary = useSessionsStore.getState().byId[sessionId]
  const { projectPath } = state.session
  const folder = summary ? sessionFolder(summary) : projectPath
  return folder === projectPath ? [folder] : [folder, projectPath]
}

/** Checks again only the media that the batch's finished tools and background work may have changed. */
function noteMediaChanges(
  sessionId: string,
  prevState: ThreadState,
  state: ThreadState,
  patches: readonly Patch[],
): void {
  const seen = new Set<string>()
  let named = false
  let wrote = false
  const folders = mediaFolders(sessionId, state)
  for (const patch of patches) {
    if (patch.op === 'thread.reset') {
      invalidateMediaForSession(sessionId)
      wrote = true
    } else if (patch.op === 'entry.appendText') {
      named ||= state.byId[patch.id]?.kind === 'agent'
    } else if (patch.op === 'session.update') {
      const running = new Set(
        patch.changes.background?.filter((task) => task.status === 'running').map(({ id }) => id),
      )
      const ended =
        'background' in patch.changes &&
        prevState.session.background?.some(
          (task) => task.status === 'running' && !running.has(task.id),
        )
      if (ended) {
        markSessionMediaStale(sessionId, folders)
        wrote = true
      }
    } else if (patch.op === 'entry.add' || patch.op === 'entry.update') {
      const id = patch.op === 'entry.add' ? patch.entry.id : patch.id
      const after = state.byId[id]
      if (after?.kind === 'agent' || after?.kind === 'user') named = true
      if (after?.kind !== 'tool' || seen.has(id)) continue
      seen.add(id)
      if (after.status === 'pending' || after.status === 'in_progress') continue
      const before = prevState.byId[id]
      if (before?.kind === 'tool' && before.status === after.status) continue
      const change = toolFileChange(after)
      if (change.kind === 'none') continue
      wrote = true
      if (change.kind === 'paths') invalidateMediaPaths(change.paths, folders[0]!)
      else markSessionMediaStale(sessionId, folders, change.text)
    }
  }
  if (named) expireForbiddenMedia(sessionId)
  if (wrote) invalidateFilePreviewCache({ sessionId, projectPath: state.session.projectPath })
  if (!isTurnRunning(state.session)) recheckStaleMedia()
}

/** 判断后台批次是否包含需要立即感知的状态跃迁或待用户交互请求。 */
function isUrgentBackgroundPatch(patch: Patch): boolean {
  if (patch.op === 'session.update') {
    return patch.changes.status !== undefined || patch.changes.pendingInterSession !== undefined
  }
  if (patch.op === 'entry.add') {
    const { entry } = patch
    if ('permission' in entry && entry.permission !== null) return true
    if ('decision' in entry && entry.decision === null) return true
    if ('outcome' in entry && entry.outcome === null) return true
    if ((entry.kind === 'decision' || entry.kind === 'genui') && entry.status === 'waiting') {
      return true
    }
    return false
  }
  if (patch.op === 'entry.update') {
    const { changes } = patch
    return (
      'permission' in changes ||
      'permissionResult' in changes ||
      'decision' in changes ||
      'outcome' in changes
    )
  }
  return false
}

function isUrgentBackgroundBatch(batch: PatchBatch): boolean {
  return batch.patches.some(isUrgentBackgroundPatch)
}

function scheduleFlushFor(sessionId: string, urgent = false): void {
  if (urgent) urgentSessions.add(sessionId)
  // Hidden windows stay on the frame channel (browser pauses rAF) until visibility restores.
  if (
    isFrameEligibleSession(sessionId) ||
    isPageHidden() ||
    typeof requestAnimationFrame !== 'function'
  ) {
    scheduleFrameFlush()
    return
  }
  ensureBackgroundTimer()
}

function dropQueuedFor(sessionId: string): void {
  if (queuedLast.delete(sessionId)) {
    queue = queue.filter((queued) => queued.sessionId !== sessionId)
  }
  if (queue.length === 0 && resync.size === 0) clearBackgroundTimer()
}

function markFresh(batch: PatchBatch, echoes: ReadonlySet<UserEntry>): void {
  const now = performance.now()
  for (const patch of batch.patches) {
    // A message shown while it was sending is already in view.
    if (patch.op !== 'entry.add' || echoes.has(patch.entry as UserEntry)) continue
    let entries = fresh.get(batch.sessionId)
    if (!entries) fresh.set(batch.sessionId, (entries = new Map()))
    for (const [id, at] of entries) if (now - at >= FRESH_FOR_MS) entries.delete(id)
    entries.set(patch.entry.id, now)
  }
}

/**
 * Called for every `session.patches` event; batches are applied once per animation frame. Until
 * then a session's batches that follow each other merge into one, and past `MAX_QUEUED_PATCHES`
 * (or on sequence gaps / global queue pressure) they are dropped for a snapshot, which the replica
 * already takes after a gap.
 */
export function receiveBatch(batch: PatchBatch): void {
  const { sessionId } = batch
  if (isEndedEpoch(batch)) return
  const urgent = isUrgentBackgroundBatch(batch)
  // The snapshot read at the next frame holds what this batch changes.
  if (resync.has(sessionId)) {
    if (urgent) scheduleFlushFor(sessionId, true)
    return
  }
  const last = queuedLast.get(sessionId)
  if (last) {
    const same = sameEpoch(batch, last)
    if (same && batch.seq <= last.seq) return
    const keepUrgent = urgent || urgentSessions.has(sessionId)
    if (same && firstSeq(batch) === last.seq + 1) {
      const end = last.patches.pop()
      last.patches.push(...coalescePatches(end ? [end, ...batch.patches] : batch.patches))
      last.seq = batch.seq
      if (last.patches.length > MAX_QUEUED_PATCHES) {
        dropQueuedFor(sessionId)
        resync.add(sessionId)
      }
      scheduleFlushFor(sessionId, keepUrgent)
      return
    }
    // A sequence gap already requires a snapshot on flush; drop stale queued patches now.
    dropQueuedFor(sessionId)
    resync.add(sessionId)
    scheduleFlushFor(sessionId, keepUrgent)
    return
  }
  if (batch.patches.length > MAX_QUEUED_PATCHES || queue.length >= MAX_QUEUED_BATCHES) {
    resync.add(sessionId)
    scheduleFlushFor(sessionId, urgent)
    return
  }
  const own: PatchBatch = {
    sessionId,
    seq: batch.seq,
    from: firstSeq(batch),
    epoch: batch.epoch,
    patches: [...batch.patches],
  }
  queue.push(own)
  queuedLast.set(sessionId, own)
  scheduleFlushFor(sessionId, urgent)
}

/**
 * Loads the page before the loaded ones, for a thread scrolled back toward them, or `now` for
 * Retry; after a failure, scrolling asks again only once its wait is over. The host sends a
 * session's patches before the page, so they apply first and the page has what they changed.
 */
export function loadOlder(sessionId: string, now = false): Promise<boolean> | undefined {
  const pending = pagesInFlight.get(sessionId)
  if (pending) return pending
  const replica = useThreadsStore.getState().replicas[sessionId]
  if (!replica?.state || replica.older === null || replica.loadingOlder) return
  if (currentSnapshotInFlight(sessionId)) return
  if (!now && replica.olderFailure && performance.now() < replica.olderFailure.retryAt) return
  return requestPage(sessionId, replica, replica.older)
}

/**
 * Loads bounded pages backward until reaching `pos`, or until `stopWhen()` returns true.
 * False when a page failed or the replica went away.
 */
export async function loadThrough(
  sessionId: string,
  pos: number,
  stopWhen?: () => boolean,
): Promise<boolean> {
  for (;;) {
    if (stopWhen?.()) return true
    const waiting = currentSnapshotInFlight(sessionId) ?? pagesInFlight.get(sessionId)
    if (waiting) {
      await waiting
      continue
    }
    if (stopWhen?.()) return true
    const replica = useThreadsStore.getState().replicas[sessionId]
    if (!replica?.state) return false
    if (replica.older === null || replica.older <= pos) return true
    const boundedFrom = Math.max(pos, replica.older - JUMP_STEP_LIMIT)
    if (!(await requestPage(sessionId, replica, replica.older, boundedFrom))) return false
  }
}

/**
 * Fetches a bounded history window around `from` or `entryId` strictly below `before`.
 * Falls back to a bounded `sessions.page` slice on older remote hosts that predate
 * `sessions.pageWindow`; returns `null` only on a legacy host when `from` is absent.
 */
async function fetchPageWindow(
  sessionId: string,
  params: { before: number; from?: number; entryId?: string; alignTurn?: boolean },
): Promise<PageWindow | null> {
  const hostKey = sessionHost(sessionId) ?? ''
  if (!legacyPageWindowHosts.has(hostKey)) {
    try {
      return await host('sessions.pageWindow', { sessionId, ...params })
    } catch (error: unknown) {
      if (errorCode(error) !== 'unknown_method') throw error
      legacyPageWindowHosts.add(hostKey)
    }
  }
  if (params.from === undefined) return null
  const bound = Math.min(params.before, params.from + LEGACY_WINDOW_LOOKAHEAD)
  if (bound <= params.from) return { entries: [], older: null, newer: null }
  const page = await host('sessions.page', { sessionId, before: bound, from: params.from })
  return {
    entries: page.entries,
    older: page.older,
    newer: bound < params.before ? bound : null,
  }
}

/**
 * Loads a bounded window around `target` so jumping to an early message in a long session arrives
 * immediately instead of pulling every intervening page. Any unloaded history between the jumped
 * window and the live tail is tracked in `replica.gap` for on-demand loading.
 */
export async function loadForJump(
  sessionId: string,
  target: { pos: number | null; entryId?: string },
): Promise<JumpLoadResult> {
  const gen = ensureReplicaGen(sessionId)
  const token = ++nextOpSeq
  jumpTokens.set(sessionId, token)
  const isActive = (): boolean =>
    isCurrentReplicaGen(sessionId, gen) && jumpTokens.get(sessionId) === token

  const snap = currentSnapshotInFlight(sessionId)
  if (snap) {
    await snap
    if (!isActive()) return { ok: false }
  }

  const replica = useThreadsStore.getState().replicas[sessionId]
  if (!replica?.state) return { ok: false }
  if (target.entryId && target.entryId in replica.state.byId) return { ok: true }
  if (replica.older === null && replica.gap === null) return { ok: true }

  // Close backward jump from an existing jumped window: extend the prefix upward without dropping it.
  if (
    replica.gap !== null &&
    replica.older !== null &&
    target.pos !== null &&
    target.pos < replica.older &&
    replica.older - target.pos <= JUMP_STEP_LIMIT
  ) {
    const before = replica.older
    try {
      const window = await fetchPageWindow(sessionId, {
        before,
        from: target.pos,
        alignTurn: true,
      })
      if (!isActive()) return { ok: false }
      if (window && window.newer === null) {
        flushFrame()
        if (!isActive()) return { ok: false }
        const latest = useThreadsStore.getState().replicas[sessionId]
        if (!latest?.state) return { ok: false }
        if (latest.older === before) {
          const nextState = prependEntries(latest.state, window.entries)
          bumpWindowEpoch(sessionId)
          setReplica(sessionId, {
            ...latest,
            state: nextState,
            older: window.older,
            loadingOlder: false,
            olderFailure: null,
          })
          return { ok: true }
        }
      }
    } catch (error: unknown) {
      if (!isActive()) return { ok: false }
      const message = errorMessage(error)
      console.warn(`Could not load entries for jump in ${sessionId}: ${message}`)
      return { ok: false, error: message }
    }
  }

  const tailBefore = replica.gap !== null ? replica.gap.before : replica.older
  if (tailBefore === null) return { ok: true }
  const tailEntryId =
    replica.gap !== null
      ? replica.gap.beforeEntryId
      : (replica.state.order.find((id) => isValidEntryId(id) && !isOptimisticSendingId(id)) ?? null)

  const params: { before: number; from?: number; entryId?: string; alignTurn: boolean } =
    target.pos !== null && target.pos < tailBefore
      ? { before: tailBefore, from: target.pos, alignTurn: true }
      : target.entryId
        ? { before: tailBefore, entryId: target.entryId, alignTurn: true }
        : target.pos !== null
          ? { before: tailBefore, from: Math.max(0, tailBefore - 1), alignTurn: true }
          : { before: tailBefore, from: 0, alignTurn: true }

  try {
    let window = await fetchPageWindow(sessionId, params)
    if (!isActive()) return { ok: false }

    if (window === null) {
      // Legacy host with no `pos` (only `entryId`): page backward in bounded chunks until found.
      const ok = await loadThrough(
        sessionId,
        0,
        () =>
          !isActive() ||
          Boolean(
            target.entryId &&
            useThreadsStore.getState().replicas[sessionId]?.state?.byId[target.entryId],
          ),
      )
      if (!isActive()) return { ok: false }
      if (ok) return { ok: true }
      const message = useThreadsStore.getState().replicas[sessionId]?.olderFailure?.message
      return message ? { ok: false, error: message } : { ok: false }
    }

    // If a cached outline position drifted and missed `entryId`, retry once by exact `entryId`.
    if (
      target.entryId &&
      params.from !== undefined &&
      !window.entries.some((entry) => entry.id === target.entryId)
    ) {
      const byIdWindow = await fetchPageWindow(sessionId, {
        before: tailBefore,
        entryId: target.entryId,
        alignTurn: true,
      })
      if (!isActive()) return { ok: false }
      if (byIdWindow && byIdWindow.entries.length > 0) window = byIdWindow
    }

    flushFrame()
    if (!isActive()) return { ok: false }
    const latest = useThreadsStore.getState().replicas[sessionId]
    if (!latest?.state) return { ok: false }
    if (window.entries.length === 0) return { ok: true }

    bumpWindowEpoch(sessionId)
    if (tailEntryId && tailEntryId in latest.state.byId) {
      const nextState = replacePrefixBefore(latest.state, tailEntryId, window.entries)
      const nextGap: HistoryGap | null =
        window.newer !== null && window.newer < tailBefore
          ? {
              from: window.newer,
              before: tailBefore,
              beforeEntryId: tailEntryId,
              loading: false,
              failure: null,
            }
          : null
      if (nextGap === null) pageBoundaries.delete(sessionId)
      setReplica(sessionId, {
        ...latest,
        state: nextState,
        older: window.older,
        loadingOlder: false,
        olderFailure: null,
        gap: nextGap,
      })
    } else {
      const nextState = prependEntries(latest.state, window.entries)
      setReplica(sessionId, {
        ...latest,
        state: nextState,
        older: window.older,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
      })
    }
    return { ok: true }
  } catch (error: unknown) {
    if (!isActive()) return { ok: false }
    const message = errorMessage(error)
    console.warn(`Could not load entries for jump in ${sessionId}: ${message}`)
    return { ok: false, error: message }
  }
}

/**
 * Loads the next bounded chunk inside `replica.gap` on demand: `'after'` advances forward from
 * `gap.from` (as the reader scrolls down from a jumped window), and `'before'` loads backward
 * below `gap.before` (as the reader scrolls up from the live tail). Closes `gap` when met.
 */
export function loadGap(
  sessionId: string,
  direction?: HistoryGapDirection,
  now = false,
): Promise<boolean> | undefined {
  const existing = gapInFlight.get(sessionId)
  if (existing) return existing
  const replica = useThreadsStore.getState().replicas[sessionId]
  const gap = replica?.gap
  if (!replica?.state || !gap || gap.loading) return
  if (currentSnapshotInFlight(sessionId)) return
  if (!now && gap.failure && performance.now() < gap.failure.retryAt) return
  const resolvedDirection: HistoryGapDirection = direction ?? gap.failure?.direction ?? 'after'

  const gen = ensureReplicaGen(sessionId)
  const epoch = ensureWindowEpoch(sessionId)
  setReplica(sessionId, { ...replica, gap: { ...gap, loading: true } })

  const run = (async (): Promise<boolean> => {
    if (resolvedDirection === 'after') {
      let cursor = gap.from
      let window: PageWindow | null = null
      for (let step = 0; step < LEGACY_GAP_EMPTY_STEPS; step++) {
        window = await fetchPageWindow(sessionId, {
          before: gap.before,
          from: cursor,
          alignTurn: false,
        })
        if (!window) return false
        if (window.entries.length > 0 || window.newer === null || window.newer <= cursor) break
        cursor = window.newer
      }
      if (!isCurrentReplicaGen(sessionId, gen) || windowEpochs.get(sessionId) !== epoch) {
        return false
      }
      if (!window) return false
      flushFrame()
      const latest = useThreadsStore.getState().replicas[sessionId]
      if (
        !latest?.state ||
        !latest.gap ||
        latest.gap.beforeEntryId !== gap.beforeEntryId ||
        latest.gap.from !== gap.from ||
        latest.gap.before !== gap.before
      ) {
        return false
      }
      const nextState = insertEntriesBefore(latest.state, gap.beforeEntryId, window.entries)
      const nextGap: HistoryGap | null =
        window.newer !== null && window.newer < gap.before
          ? { ...latest.gap, from: window.newer, loading: false, failure: null }
          : null
      setReplica(sessionId, { ...latest, state: nextState, gap: nextGap })
      return true
    }

    const page = await host('sessions.page', { sessionId, before: gap.before })
    if (!isCurrentReplicaGen(sessionId, gen) || windowEpochs.get(sessionId) !== epoch) {
      return false
    }
    flushFrame()
    const latest = useThreadsStore.getState().replicas[sessionId]
    if (
      !latest?.state ||
      !latest.gap ||
      latest.gap.beforeEntryId !== gap.beforeEntryId ||
      latest.gap.from !== gap.from ||
      latest.gap.before !== gap.before
    ) {
      return false
    }
    const firstAdded = page.entries.find((entry) => !(entry.id in latest.state!.byId))?.id
    const nextState = insertEntriesBefore(latest.state, gap.beforeEntryId, page.entries)
    const nextGap: HistoryGap | null =
      page.older === null || page.older <= gap.from
        ? null
        : {
            ...latest.gap,
            before: page.older,
            beforeEntryId: firstAdded ?? latest.gap.beforeEntryId,
            loading: false,
            failure: null,
          }
    setReplica(sessionId, { ...latest, state: nextState, gap: nextGap })
    return true
  })()
    .catch((error: unknown) => {
      if (!isCurrentReplicaGen(sessionId, gen) || windowEpochs.get(sessionId) !== epoch) {
        return false
      }
      const message = errorMessage(error)
      console.warn(`Could not load skipped entries of ${sessionId}: ${message}`)
      const current = useThreadsStore.getState().replicas[sessionId]
      if (current?.gap?.loading) {
        const sameDirection = current.gap.failure?.direction === resolvedDirection
        const count = (sameDirection ? (current.gap.failure?.count ?? 0) : 0) + 1
        const wait = Math.min(OLDER_RETRY_MS * 2 ** (count - 1), OLDER_RETRY_MAX_MS)
        setReplica(sessionId, {
          ...current,
          gap: {
            ...current.gap,
            loading: false,
            failure: {
              message,
              direction: resolvedDirection,
              count,
              retryAt: performance.now() + wait,
            },
          },
        })
      }
      return false
    })
    .finally(() => {
      if (gapInFlight.get(sessionId) === run) gapInFlight.delete(sessionId)
    })

  gapInFlight.set(sessionId, run)
  return run
}

/**
 * Drops a detached jumped prefix and its history gap, keeping the live tail intact with `older`
 * restored to `gap.before` (used when jumping to latest or sending a new message).
 */
export function collapseHistoryGap(sessionId: string): void {
  const replica = useThreadsStore.getState().replicas[sessionId]
  if (!replica?.state || !replica.gap) return
  const { before, beforeEntryId } = replica.gap
  if (!(beforeEntryId in replica.state.byId)) return
  const nextState = replacePrefixBefore(replica.state, beforeEntryId, [])
  bumpWindowEpoch(sessionId)
  setReplica(sessionId, {
    ...replica,
    state: nextState,
    older: before,
    loadingOlder: false,
    olderFailure: null,
    gap: null,
  })
}

/** Requests the page before `before`, or back to `from`; resolves with whether it arrived. */
function requestPage(
  sessionId: string,
  replica: Replica,
  before: number,
  from?: number,
): Promise<boolean> {
  const gen = ensureReplicaGen(sessionId)
  const epoch = ensureWindowEpoch(sessionId)
  setReplica(sessionId, { ...replica, loadingOlder: true })
  const run = host(
    'sessions.page',
    from === undefined ? { sessionId, before } : { sessionId, before, from },
  )
    .then((page) => {
      if (!isCurrentReplicaGen(sessionId, gen) || windowEpochs.get(sessionId) !== epoch) {
        return false
      }
      receivePage(sessionId, before, page)
      return true
    })
    .catch((error: unknown) => {
      if (!isCurrentReplicaGen(sessionId, gen) || windowEpochs.get(sessionId) !== epoch) {
        return false
      }
      const message = errorMessage(error)
      console.warn(`Could not load older entries of ${sessionId}: ${message}`)
      const current = useThreadsStore.getState().replicas[sessionId]
      if (current?.loadingOlder) {
        const count = (current.olderFailure?.count ?? 0) + 1
        const wait = Math.min(OLDER_RETRY_MS * 2 ** (count - 1), OLDER_RETRY_MAX_MS)
        setReplica(sessionId, {
          ...current,
          loadingOlder: false,
          olderFailure: { message, count, retryAt: performance.now() + wait },
        })
      }
      return false
    })
    .finally(() => {
      if (pagesInFlight.get(sessionId) === run) pagesInFlight.delete(sessionId)
    })
  pagesInFlight.set(sessionId, run)
  return run
}

function receivePage(sessionId: string, before: number, page: OlderPage): void {
  flushFrame()
  const replica = useThreadsStore.getState().replicas[sessionId]
  // A snapshot or jump replaced the replica while the page was on its way.
  if (!replica?.state || replica.older !== before) return
  const prevFirstId = replica.state.order[0]
  const nextState = prependEntries(replica.state, page.entries)
  if (
    replica.gap === null &&
    nextState !== replica.state &&
    isValidEntryId(prevFirstId) &&
    !isOptimisticSendingId(prevFirstId)
  ) {
    const list = pageBoundaries.get(sessionId) ?? []
    if (!list.some((item) => item.entryId === prevFirstId)) {
      list.push({ entryId: prevFirstId, older: before })
      pageBoundaries.set(sessionId, list)
    }
  }
  setReplica(sessionId, {
    ...replica,
    state: nextState,
    older: page.older,
    loadingOlder: false,
    olderFailure: null,
  })
}

/** The sessions the split holds, which stay watched besides the few recent others. */
export function keepWatched(sessionIds: readonly string[]): void {
  layoutKnown = true
  const next = [...sessionIds]
  if (next.length === pinned.length && next.every((id, i) => id === pinned[i])) return
  const prevPinned = pinnedSet
  pinned = next
  pinnedSet = new Set(next)
  let hasQueuedShown = false
  for (const sessionId of next) {
    if (!prevPinned.has(sessionId) && (queuedLast.has(sessionId) || resync.has(sessionId))) {
      hasQueuedShown = true
    }
    if (!watched.includes(sessionId)) void focusSession(sessionId)
  }
  if (hasQueuedShown) {
    scheduleFrameFlush()
  }
  dropUnwatched()
}

function clearSessionBuffers(sessionId: string): void {
  pending.delete(sessionId)
  pendingOverflow.delete(sessionId)
  pageBoundaries.delete(sessionId)
  fresh.delete(sessionId)
  sending.delete(sessionId)
  resync.delete(sessionId)
  urgentSessions.delete(sessionId)
  dropQueuedFor(sessionId)
  if (writingActivities.delete(sessionId)) scheduleWritingStallCheck()
}

/**
 * Reads a full tool entry from the host when the page received a digested summary
 * (`TOOL_DIGESTS_FEATURE`), deduplicating concurrent reads for the same entry.
 */
export function loadFullEntry(sessionId: string, entryId: string): Promise<void> {
  const current = useThreadsStore.getState().replicas[sessionId]?.state?.byId[entryId]
  if (!hasToolDigest(current)) return Promise.resolve()
  const key = `${sessionId}\0${entryId}`
  const existing = entriesInFlight.get(key)
  if (existing) return existing
  const gen = ensureReplicaGen(sessionId)
  const run = host('sessions.entry', { sessionId, entryId })
    .then((full) => {
      if (!isCurrentReplicaGen(sessionId, gen)) return
      const replica = useThreadsStore.getState().replicas[sessionId]
      const latest = replica?.state?.byId[entryId]
      if (!replica?.state || !latest || latest.kind !== 'tool' || full.kind !== 'tool') return
      const merged: ThreadEntry = {
        ...full,
        // Keep fresher live status/permission fields if a patch arrived while loading.
        status: latest.status,
        permission: latest.permission,
        permissionResult: latest.permissionResult,
      }
      setReplica(sessionId, {
        ...replica,
        state: {
          ...replica.state,
          byId: { ...replica.state.byId, [entryId]: merged },
        },
      })
    })
    .finally(() => {
      if (entriesInFlight.get(key) === run) entriesInFlight.delete(key)
    })
  entriesInFlight.set(key, run)
  return run
}

function isActiveReplica(replica: Replica | undefined): boolean {
  const status = replica?.state?.session.status
  return status === 'running' || status === 'awaiting_permission' || status === 'starting'
}

function evictPrefetchedReplicas(dropped: ReadonlySet<string>): void {
  for (const sessionId of dropped) {
    invalidateReplica(sessionId)
    void host('sessions.unwatch', { sessionId }).catch(() => {})
    clearSessionBuffers(sessionId)
  }
  useThreadsStore.setState((s) => {
    let changed = false
    const next = { ...s.replicas }
    for (const sessionId of dropped) {
      if (sessionId in next) {
        delete next[sessionId]
        changed = true
      }
    }
    return changed ? { replicas: next } : s
  })
}

const prefetcher = createThreadPrefetcher({
  isWeb: isWebClient,
  isTracked: (id) => watched.includes(id) || observed.includes(id),
  isPinned: (id) => pinnedSet.has(id),
  hasLiveViewer: (id) => liveViewers.has(id),
  replicaStatus: (id) => useThreadsStore.getState().replicas[id]?.status ?? null,
  hasInFlightSnapshot: (id) => Boolean(currentSnapshotInFlight(id)),
  startFetch: (sessionId) => {
    ensureReplicaGen(sessionId)
    const watching = host('sessions.watch', { sessionId }).catch(() => {})
    const fetching = fetchSnapshot(sessionId, 'sessions.open', false, undefined, () =>
      prefetcher.isPrefetchOnly(sessionId),
    )
    return Promise.all([watching, fetching]).then(() => {})
  },
  evictReplica: evictPrefetchedReplicas,
})

/**
 * Speculatively warms a cold session's snapshot into the isolated prefetch pool without stealing
 * focus, mutating `watched`/`pinned` state, or evicting active conversations.
 */
export function prefetchSession(sessionId: string): Promise<void> {
  return prefetcher.prefetch(sessionId)
}

/**
 * 淘汰超出窗口数量的最近观察会话（分屏内置顶会话始终保留）：
 * - 桌面端对已切至后台、加载了大量历史分页的超长静止会话优先按分页边界裁剪回尾部窗口（保留
 *   热切换与 WeakMap 缓存，并精确回滚 `older` 游标），仅在无可用内部边界时整条释放；
 * - 其次按 LRU 淘汰静止会话，尽量保留运行中会话（不超过硬上限 MAX_KEEP_WATCHED_DESKTOP）。
 */
function dropUnwatched(): void {
  const web = isWebClient()
  const replicas = useThreadsStore.getState().replicas
  const limit = keepWatchedLimit()
  const recent = watched.filter((sessionId) => !pinned.includes(sessionId))
  const dropped = new Set<string>()
  const trimmed = new Map<string, Replica>()

  if (web) {
    for (const id of recent.slice(0, Math.max(0, recent.length - limit))) dropped.add(id)
  } else {
    const mostRecent = recent.at(-1)
    // 先收敛已经切走（非最新一条）且加载了大量历史页的静止长会话，防止后台多长会话堆内存暴涨。
    for (const id of recent) {
      if (id === mostRecent) continue
      const replica = replicas[id]
      if (
        !replica?.state ||
        isActiveReplica(replica) ||
        liveViewers.has(id) ||
        replica.state.order.length <= MAX_BACKGROUND_REPLICA_ENTRIES
      ) {
        continue
      }
      if (pagesInFlight.has(id) || gapInFlight.has(id) || currentSnapshotInFlight(id)) continue
      const compact = trimBackgroundReplica(
        id,
        replica,
        MAX_BACKGROUND_REPLICA_ENTRIES,
        pageBoundaries,
        bumpWindowEpoch,
      )
      if (compact) trimmed.set(id, compact)
      else dropped.add(id)
    }

    const remaining = recent.filter((id) => !dropped.has(id))
    let excess = remaining.length - limit
    if (excess > 0) {
      // 优先按 LRU 淘汰非运行中的静止会话。
      for (const id of remaining) {
        if (excess <= 0) break
        if (isActiveReplica(replicas[id])) continue
        dropped.add(id)
        excess--
      }
      // 若仅运行中会话也超出硬上限，再按 LRU 回收最老的会话。
      const afterIdle = remaining.filter((id) => !dropped.has(id))
      let hardExcess = afterIdle.length - MAX_KEEP_WATCHED_DESKTOP
      for (const id of afterIdle) {
        if (hardExcess <= 0) break
        dropped.add(id)
        hardExcess--
      }
    }
  }

  for (const id of dropped) trimmed.delete(id)
  if (dropped.size === 0 && trimmed.size === 0) return
  for (let i = watched.length - 1; i >= 0; i--) {
    const sessionId = watched[i]!
    if (!dropped.has(sessionId)) continue
    watched.splice(i, 1)
    invalidateReplica(sessionId)
    void host('sessions.unwatch', { sessionId }).catch(() => {})
    clearSessionBuffers(sessionId)
  }
  useThreadsStore.setState((s) => {
    let changed = false
    const next = { ...s.replicas }
    for (const [sessionId, compact] of trimmed) {
      if (sessionId in next) {
        next[sessionId] = compact
        changed = true
      }
    }
    for (const sessionId of dropped) {
      if (sessionId in next) {
        delete next[sessionId]
        changed = true
      }
    }
    return changed ? { replicas: next } : s
  })
}

/** Evicts excess secondary card observers without touching user-watched or pinned sessions. */
function dropObserved(): void {
  const replicas = useThreadsStore.getState().replicas
  const dropped = pickObservedDrops(observed, observedLimits(), {
    isPinned: (id) => pinnedSet.has(id),
    hasLiveViewer: (id) => liveViewers.has(id),
    isActive: (id) => isActiveReplica(replicas[id]),
  })
  if (dropped.size === 0) return
  for (let i = observed.length - 1; i >= 0; i--) {
    const sessionId = observed[i]!
    if (!dropped.has(sessionId)) continue
    observed.splice(i, 1)
    invalidateReplica(sessionId)
    void host('sessions.unwatch', { sessionId }).catch(() => {})
    clearSessionBuffers(sessionId)
  }
  useThreadsStore.setState((s) => {
    let changed = false
    const next = { ...s.replicas }
    for (const sessionId of dropped) {
      if (sessionId in next) {
        delete next[sessionId]
        changed = true
      }
    }
    return changed ? { replicas: next } : s
  })
}

function openTrackedSession(sessionId: string, wasTracked: boolean): Promise<void> {
  const replica = useThreadsStore.getState().replicas[sessionId]
  if (wasTracked && replica?.status === 'ready') {
    if (queuedLast.has(sessionId) || resync.has(sessionId)) {
      urgentSessions.add(sessionId)
      scheduleFrameFlush()
    }
    void host('sessions.watch', { sessionId }).catch(() => {})
    return Promise.resolve()
  }
  ensureReplicaGen(sessionId)
  if (!replica) setReplica(sessionId, { ...EMPTY, status: 'loading' })
  else if (replica.status === 'error')
    setReplica(sessionId, { ...replica, status: 'loading', error: null })
  const watching = host('sessions.watch', { sessionId }).catch(() => {})
  const method = replica?.state ? 'sessions.snapshot' : 'sessions.open'
  return Promise.all([watching, fetchSnapshot(sessionId, method)]).then(() => {})
}

/** Shows a session: watches it, loads its replica if needed, and keeps a few recent ones live. */
export function focusSession(sessionId: string): Promise<void> {
  const at = watched.indexOf(sessionId)
  if (at >= 0) watched.splice(at, 1)
  const obsAt = observed.indexOf(sessionId)
  if (obsAt >= 0) observed.splice(obsAt, 1)
  const wasPrefetched = prefetcher.take(sessionId)
  watched.push(sessionId)
  dropUnwatched()
  return openTrackedSession(sessionId, at >= 0 || obsAt >= 0 || wasPrefetched)
}

/** Watches a session for a secondary card without taking a user `watched` slot or evicting user chats. */
export function observeSession(sessionId: string): Promise<void> {
  const inWatched = watched.includes(sessionId)
  let wasObserved = false
  let wasPrefetched = false
  if (!inWatched) {
    const at = observed.indexOf(sessionId)
    wasObserved = at >= 0
    if (at >= 0) observed.splice(at, 1)
    wasPrefetched = prefetcher.take(sessionId)
    observed.push(sessionId)
    dropObserved()
  }
  return openTrackedSession(sessionId, inWatched || wasObserved || wasPrefetched)
}

/**
 * After the agent host restarts, every watched session is watched again from a new snapshot; with
 * `only`, the sessions it picks, as those on a host whose connection opened again. The patches that
 * wait for a frame or a snapshot go: the new snapshot has what they changed, and a restarted host
 * counts from the start again, so they could pass for the next ones after it.
 */
export function rewatchAll(only?: (sessionId: string) => boolean): void {
  invalidateOutlines(only)
  prefetcher.evictMatching(only)
  if (!only) legacyPageWindowHosts.clear()
  for (const sessionId of [...watched, ...observed]) {
    if (only && !only(sessionId)) continue
    legacyPageWindowHosts.delete(sessionHost(sessionId) ?? '')
    const gen = bumpReplicaGen(sessionId)
    pending.delete(sessionId)
    pendingOverflow.delete(sessionId)
    resync.delete(sessionId)
    dropQueuedFor(sessionId)
    bumpWindowEpoch(sessionId)
    jumpTokens.delete(sessionId)
    clearInFlightEntries(sessionId)
    forgetOutline(sessionId)
    const shown = (): boolean =>
      isCurrentReplicaGen(sessionId, gen) &&
      (watched.includes(sessionId) || observed.includes(sessionId))
    void rewatches.start(
      sessionId,
      async () => {
        if (!shown()) return
        const problems: unknown[] = []
        const note = (error: unknown): void => void problems.push(error)
        await host('sessions.watch', { sessionId }).catch(note)
        if (!shown()) return
        await fetchSnapshot(sessionId, 'sessions.snapshot', false, note)
        const lost = problems.find(timedOut)
        if (lost !== undefined) throw lost
      },
      { again: timedOut },
    )
  }
}

export function forgetSession(sessionId: string): void {
  const at = watched.indexOf(sessionId)
  if (at >= 0) watched.splice(at, 1)
  const obsAt = observed.indexOf(sessionId)
  if (obsAt >= 0) observed.splice(obsAt, 1)
  prefetcher.forget(sessionId)
  invalidateReplica(sessionId)
  clearSessionBuffers(sessionId)
  suggestionHolds.delete(sessionId)
  forgetOutline(sessionId)
  forgetReadingPosition(sessionId)
  endedEpochs.delete(sessionId)
  useThoughtTranslationsStore.getState().clearSession(sessionId)
  clearSessionContext(sessionId)
  useThreadsStore.setState((s) => {
    if (!(sessionId in s.replicas)) return s
    const replicas = { ...s.replicas }
    delete replicas[sessionId]
    return { replicas }
  })
}

/**
 * Catches a session up with its host: the host sends the patches it holds back before it answers,
 * so they are applied here without waiting for a frame. False when the host did not answer, which
 * leaves the replica as it was.
 */
export async function catchUpSession(sessionId: string): Promise<boolean> {
  const gen = replicaGens.get(sessionId)
  if (gen === undefined) return false
  let latest: SessionSnapshot
  try {
    latest = await host('sessions.snapshot', { sessionId })
  } catch {
    return false
  }
  if (!isCurrentReplicaGen(sessionId, gen)) return false
  flush()
  const replica = useThreadsStore.getState().replicas[sessionId]
  if (!replica?.state) return false
  if (replica.seq < latest.seq || !sameEpoch(replica, latest)) {
    await fetchSnapshot(sessionId, 'sessions.snapshot', true)
  }
  return true
}

/** Retries opening a session whose snapshot failed. */
export function reloadSession(sessionId: string): Promise<void> {
  invalidateMediaForSession(sessionId)
  return fetchSnapshot(sessionId, 'sessions.open')
}

const textOf = (content: readonly UserContent[]) =>
  content.map((part) => (part.type === 'text' ? part.text : '')).join('')

function refsOf(content: readonly UserContent[]): ContentRef[] {
  const refs: ContentRef[] = []
  for (const part of content) {
    if (part.type === 'ref') refs.push(part.ref)
  }
  return refs
}

function sameRef(a: ContentRef, b: ContentRef): boolean {
  switch (a.kind) {
    case 'attachment':
      if (b.kind !== 'attachment') return false
      if (a.attachment.id && b.attachment.id) return a.attachment.id === b.attachment.id
      return a.attachment.type === b.attachment.type && a.attachment.name === b.attachment.name
    case 'image':
      if (b.kind !== 'image' || a.mimeType !== b.mimeType) return false
      if ('blob' in a && 'blob' in b) return a.blob === b.blob
      if ('data' in a && 'data' in b) return a.data === b.data
      return true
    case 'audio':
      return (
        b.kind === 'audio' && a.mimeType === b.mimeType && a.size === b.size && a.name === b.name
      )
    case 'video':
      return (
        b.kind === 'video' && a.mimeType === b.mimeType && a.size === b.size && a.name === b.name
      )
    case 'link':
      return b.kind === 'link' && a.uri === b.uri && a.name === b.name
    case 'terminal':
      return b.kind === 'terminal' && a.terminalId === b.terminalId
    case 'page':
      return b.kind === 'page' && a.tabId === b.tabId
    case 'device':
      return b.kind === 'device' && a.deviceId === b.deviceId
    case 'plugin':
      return (
        b.kind === 'plugin' &&
        a.pluginId === b.pluginId &&
        a.source === b.source &&
        a.item === b.item
      )
    case 'unsupported':
      return b.kind === 'unsupported' && a.label === b.label
  }
}

/**
 * Whether a host user entry carries the same text and attachment/ref fingerprint as an optimistic
 * send, allowing host-enriched fields such as expanded slash commands, settled attachment metadata,
 * or stored image blobs.
 */
function sameContent(a: readonly UserContent[], b: readonly UserContent[]): boolean {
  if (textOf(a) !== textOf(b)) return false
  const refsA = refsOf(a)
  const refsB = refsOf(b)
  if (refsA.length !== refsB.length) return false
  return refsA.every((ref, i) => sameRef(ref, refsB[i]!))
}

function isIdleStatus(status: SessionStatus): boolean {
  return status === 'ready' || status === 'closed'
}

function hasPendingSend(sessionId: string): boolean {
  return (
    (sending.get(sessionId)?.length ?? 0) > 0 || (suggestionHolds.get(sessionId)?.size ?? 0) > 0
  )
}

function withClearedSuggestion(state: ThreadState): ThreadState {
  if (state.session.suggestion == null) return state
  const next = { ...state, session: { ...state.session, suggestion: null } }
  shareSignatureSlot(state, next)
  return next
}

function withRestoredSuggestion(
  sessionId: string,
  state: ThreadState,
  previous: string | null,
  superseded: boolean,
): ThreadState {
  if (
    previous === null ||
    superseded ||
    hasPendingSend(sessionId) ||
    state.session.suggestion != null ||
    !isIdleStatus(state.session.status)
  ) {
    return state
  }
  const next = { ...state, session: { ...state.session, suggestion: previous } }
  shareSignatureSlot(state, next)
  return next
}

function markSupersededFromPatches(sessionId: string, patches: readonly Patch[]): void {
  const supersedes = patches.some(
    (patch) =>
      patch.op === 'session.update' &&
      ('suggestion' in patch.changes ||
        (patch.changes.status !== undefined && !isIdleStatus(patch.changes.status))),
  )
  if (!supersedes) return
  for (const item of sending.get(sessionId) ?? []) item.suggestionSuperseded = true
  for (const hold of suggestionHolds.get(sessionId) ?? []) hold.superseded = true
}

function markSupersededFromSnapshot(sessionId: string, state: ThreadState): void {
  const idle = isIdleStatus(state.session.status)
  const reported = state.session.suggestion ?? null
  for (const item of sending.get(sessionId) ?? []) {
    if (!idle || reported !== item.clearedSuggestion) item.suggestionSuperseded = true
  }
  for (const hold of suggestionHolds.get(sessionId) ?? []) {
    if (!idle || reported !== hold.clearedSuggestion) hold.superseded = true
  }
}

function hasSuggestionAfter(patches: readonly Patch[], index: number): boolean {
  let latest: string | null | undefined
  for (let i = index + 1; i < patches.length; i++) {
    const patch = patches[i]!
    if (patch.op === 'session.update' && 'suggestion' in patch.changes) {
      latest = patch.changes.suggestion
    }
  }
  return latest != null
}

/**
 * Optimistically clears the session's next-message suggestion while a send without an optimistic
 * thread entry (such as an agent switch) is in flight. Call the returned function with `true`
 * when the send fails to restore the cleared suggestion if it was not superseded meanwhile.
 */
export function suppressSuggestion(sessionId: string): (restore?: boolean) => void {
  const replica = useThreadsStore.getState().replicas[sessionId]
  const hold: SuggestionHold = {
    clearedSuggestion: replica?.state?.session.suggestion ?? null,
    superseded: false,
  }
  let holds = suggestionHolds.get(sessionId)
  if (!holds) suggestionHolds.set(sessionId, (holds = new Set()))
  holds.add(hold)
  if (replica?.state && replica.state.session.suggestion != null) {
    setReplica(sessionId, { ...replica, state: withClearedSuggestion(replica.state) })
  }
  return (restore = false) => {
    const currentHolds = suggestionHolds.get(sessionId)
    if (!currentHolds?.delete(hold)) return
    if (currentHolds.size === 0) suggestionHolds.delete(sessionId)
    if (!restore) return
    const current = useThreadsStore.getState().replicas[sessionId]
    if (!current?.state) return
    const next = withRestoredSuggestion(
      sessionId,
      current.state,
      hold.clearedSuggestion,
      hold.superseded,
    )
    if (next !== current.state) setReplica(sessionId, { ...current, state: next })
  }
}

/**
 * Shows a message the user sent at the end of the session's thread at once and clears any stale
 * next-message suggestion on the replica. The host's own entry takes its place when it comes; the
 * returned function takes it away before that, for a send that failed or went to the queue.
 */
export function showSending(
  sessionId: string,
  content: UserContent[],
): (options?: { restoreSuggestion?: boolean }) => void {
  const replica = useThreadsStore.getState().replicas[sessionId]
  const order = replica?.state?.order ?? []
  const after = replica?.state
    ? (order.findLast((id) => isValidEntryId(id) && !isOptimisticSendingId(id)) ?? null)
    : null
  const list = sending.get(sessionId) ?? []
  const item: Sending = {
    entry: { kind: 'user', id: `sending-${++sendingCount}`, content, at: Date.now() },
    sentAt: Date.now(),
    after,
    empty: Boolean(replica?.state) && after === null,
    clearedSuggestion: replica?.state?.session.suggestion ?? null,
    suggestionSuperseded: false,
  }
  list.push(item)
  sending.set(sessionId, list)
  let entries = fresh.get(sessionId)
  if (!entries) fresh.set(sessionId, (entries = new Map()))
  entries.set(item.entry.id, performance.now())
  if (replica?.state)
    setReplica(sessionId, { ...replica, state: withSending(sessionId, replica.state) })
  return (options) => {
    const kept = sending.get(sessionId)
    const at = kept?.indexOf(item) ?? -1
    if (!kept || at < 0) return
    kept.splice(at, 1)
    if (kept.length === 0) sending.delete(sessionId)
    const current = useThreadsStore.getState().replicas[sessionId]
    if (current?.state) {
      let next = withoutEntry(current.state, item.entry.id)
      if (options?.restoreSuggestion) {
        next = withRestoredSuggestion(
          sessionId,
          next,
          item.clearedSuggestion,
          item.suggestionSuperseded,
        )
      }
      setReplica(sessionId, { ...current, state: next })
    }
  }
}

/**
 * A message a person sent from this client: unmarked from a local window, or carrying `device`
 * when this is the web client (matching this browser's device id once welcomed) or the session lives
 * on another host. Excludes agent-to-agent (`from`), card approvals, and Kettu system messages, and
 * includes `steered` echoes so an optimistic sending entry never leaks if a host delivers a
 * follow-up as steered.
 */
function isOwnMessage(sessionId: string, entry: ThreadEntry): entry is UserEntry {
  if (entry.kind !== 'user' || entry.from || entry.approval || entry.kettu) return false
  // Another host gives this client an id of its own, so there any device's message counts.
  if (sessionHost(sessionId) !== null) return Boolean(entry.device)
  if (isWebClient()) {
    if (!entry.device) return false
    const ownDeviceId = useWebHostStore.getState().host?.device.id ?? null
    return ownDeviceId === null || entry.device.id === ownDeviceId
  }
  return !entry.device
}

interface MatchedEchoes {
  entries: Set<UserEntry>
  settledIds: string[]
  remaining: Sending[]
  /** Index of the last patch in the batch that matched a pending optimistic send, or -1. */
  lastEchoIndex: number
}

const NO_ECHOES: MatchedEchoes = {
  entries: new Set(),
  settledIds: [],
  remaining: [],
  lastEchoIndex: -1,
}

/**
 * Matches the batch's new user entries against pending optimistic sends, oldest first. Scans until
 * every pending send has matched so an unrelated message earlier in the batch never hides a real
 * echo that follows it.
 */
function matchBatchEchoes(batch: PatchBatch): MatchedEchoes {
  const list = sending.get(batch.sessionId)
  if (!list || list.length === 0) return NO_ECHOES
  const remaining = [...list]
  const entries = new Set<UserEntry>()
  const settledIds: string[] = []
  let lastEchoIndex = -1
  for (let i = 0; i < batch.patches.length; i++) {
    const patch = batch.patches[i]!
    if (patch.op !== 'entry.add' || !isOwnMessage(batch.sessionId, patch.entry)) continue
    const echo = patch.entry
    const at = remaining.findIndex((item) => sameContent(item.entry.content, echo.content))
    if (at < 0) continue
    const [gone] = remaining.splice(at, 1)
    if (gone) {
      entries.add(echo)
      settledIds.push(gone.entry.id)
      lastEchoIndex = i
    }
    if (remaining.length === 0) break
  }
  return { entries, settledIds, remaining, lastEchoIndex }
}

/** Takes away the optimistic entries `matched` settled, and keeps the others at the thread's end. */
function applySettledSending(
  sessionId: string,
  state: ThreadState,
  matched: MatchedEchoes,
  patches: readonly Patch[],
): ThreadState {
  for (const id of matched.settledIds) state = withoutEntry(state, id)
  if (matched.remaining.length === 0) {
    sending.delete(sessionId)
    if (
      matched.lastEchoIndex >= 0 &&
      state.session.suggestion != null &&
      !hasSuggestionAfter(patches, matched.lastEchoIndex)
    ) {
      state = withClearedSuggestion(state)
    }
    if (suggestionHolds.has(sessionId)) state = withClearedSuggestion(state)
    return state
  }
  sending.set(sessionId, matched.remaining)
  return withSending(sessionId, state)
}

/** After a snapshot: the messages it holds already go, the others stay at its end. */
function settleSnapshot(sessionId: string, state: ThreadState): ThreadState {
  const list = sending.get(sessionId) ?? []
  const taken = new Set<string>()
  const echoed = (item: Sending) => {
    const start = item.after === null ? -1 : state.order.indexOf(item.after)
    for (let i = state.order.length - 1; i > start; i--) {
      const id = state.order[i]!
      const entry = state.byId[id]
      if (!entry || taken.has(id) || !isOwnMessage(sessionId, entry)) continue
      if (!sameContent(item.entry.content, entry.content)) continue
      // Without the entry it followed (and when the thread already had history), only a message
      // from about the send's time is its own.
      if (start < 0 && !item.empty && (entry.at ?? 0) < item.sentAt - ECHO_SKEW_MS) continue
      taken.add(id)
      return true
    }
    return false
  }
  const kept = list.filter((item) => !echoed(item))
  if (kept.length === 0) {
    sending.delete(sessionId)
    return state
  }
  sending.set(sessionId, kept)
  return withSending(sessionId, state)
}

/** `state` with the messages still sending at its end, in the order they were sent. */
function withSending(sessionId: string, state: ThreadState): ThreadState {
  const list = sending.get(sessionId) ?? []
  const clearSuggestion = list.length > 0 && state.session.suggestion != null
  const ids = new Set(list.map((item) => item.entry.id))
  const tail = state.order.slice(state.order.length - list.length)
  const entriesUnchanged = list.every(
    (item, i) => tail[i] === item.entry.id && state.byId[item.entry.id] === item.entry,
  )
  if (entriesUnchanged && !clearSuggestion) return state
  const session = clearSuggestion ? { ...state.session, suggestion: null } : state.session
  if (entriesUnchanged) {
    const next = { ...state, session }
    shareSignatureSlot(state, next)
    return next
  }
  const byId = { ...state.byId }
  for (const item of list) byId[item.entry.id] = item.entry
  return {
    ...state,
    session,
    byId,
    order: [...state.order.filter((id) => !ids.has(id)), ...list.map((item) => item.entry.id)],
  }
}

function withoutEntry(state: ThreadState, entryId: string): ThreadState {
  if (!(entryId in state.byId)) return state
  const byId = { ...state.byId }
  delete byId[entryId]
  return { ...state, byId, order: state.order.filter((id) => id !== entryId) }
}

/** Permanently dismisses a recovered `turn_failed` notice entry via the agent host. */
export async function dismissTurnFailedNotice(sessionId: string, entryId: string): Promise<void> {
  await host('sessions.dismissNotice', { sessionId, entryId })
}

/** Clears the skipped-project-config banner state for one session replica (e.g. non-live stored session). */
export function clearProjectConfigSkipped(sessionId: string): void {
  const replica = useThreadsStore.getState().replicas[sessionId]
  if (!replica?.state?.session.projectConfigSkipped) return
  const next: ThreadState = {
    ...replica.state,
    session: { ...replica.state.session, projectConfigSkipped: null },
  }
  shareSignatureSlot(replica.state, next)
  setReplica(sessionId, { ...replica, state: next })
}

/** Clears the skipped-project-config banner state on closed replicas for a folder on `hostId`. */
export function clearFolderProjectConfigSkipped(hostId: string | null, folder: string): void {
  const { replicas } = useThreadsStore.getState()
  for (const [sessionId, replica] of Object.entries(replicas)) {
    const skipped = replica?.state?.session.projectConfigSkipped
    if (!skipped || skipped.folder !== folder) continue
    if (sessionHost(sessionId) !== hostId) continue
    clearProjectConfigSkipped(sessionId)
  }
}
