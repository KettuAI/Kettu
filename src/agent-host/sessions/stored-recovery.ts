import type { Patch, ThreadEntry } from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { StoredThread, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'
import { idNumber, RECOVERED_CARRY_ID } from './fork'
import type { Live } from './live'
import { sanitizePositioned } from './stored-entries'

export interface StoredRecoveryHost {
  readonly threads: ThreadStore | null | undefined
  readonly checkpointMs: number
  readonly maxRetryMs: number
  isStopped(): boolean
  now(): number
  isLiveCurrent(live: Live): boolean
  hasActiveTransition(live: Live): boolean
  titleOf(live: Live): string
  nextId(live: Live): string
  hydrateStoredThread(sessionId: string, thread: StoredThread): Promise<StoredThread>
  fill(live: Live, stored: StoredThread): void
  emit(live: Live, patches: Patch[]): void
  scheduleFlush(live: Live): void
  scheduleCheckpoint(live: Live): void
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  refreshRelease(live: Live): void
  save(live: Live): void
  log(level: 'info' | 'warn' | 'error', message: string): void
  attention(sessionId: string, kind: 'error', title: string, message: string): void
}

export type StoredReadResult =
  { ok: true; thread: StoredThread | null } | { ok: false; error: unknown }

export type StoredRecoveryOutcome = 'recovered' | 'empty' | 'failed' | 'deferred' | 'aborted'

/**
 * Whether `live` is completely idle so stored history can be safely read and merged without
 * colliding with active turns, replays, pending user prompts, or running background tools.
 */
export function canMergeStoredRecovery(
  host: StoredRecoveryHost,
  live: Live,
  options?: { allowClosing?: boolean },
): boolean {
  if (live.removing || (!options?.allowClosing && live.closing)) return false
  if (live.replaying) return false
  if (live.turn !== null || live.agentTurn || live.unansweredCancel !== null) return false
  if (live.opening !== null || live.attaching !== null || live.detaching !== null) return false
  if (live.permissions.size > 0 || live.workRequests.size > 0) return false
  if (
    live.apps.size > 0 ||
    live.setups.size > 0 ||
    live.fileAccessRequests.size > 0 ||
    live.ask !== null
  ) {
    return false
  }
  if (live.waitingSince.size > 0 || live.lateCards.size > 0) return false
  if (live.background || live.thread.session.waitingBackground === true) return false
  if (live.thread.session.background?.some((task) => task.status === 'running')) return false
  if (live.activity.current(live.thread) !== null) return false
  for (const id of live.thread.order) {
    const entry = live.thread.byId[id]
    if (entry?.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')) {
      return false
    }
  }
  if (
    live.handoff !== null ||
    live.rewinding !== null ||
    live.switchingBranch === true ||
    live.proactiveCompact !== null ||
    live.applyingPendingSwitch !== null
  ) {
    return false
  }
  if (live.first !== null || live.heldFirst !== null || live.promptSubmitHolds > 0) return false
  if (host.hasActiveTransition(live)) return false
  return true
}

/** Reads whatever thread is stored for `record.id`, regardless of stored head. */
export async function readStoredThreadAnyHead(
  host: StoredRecoveryHost,
  record: SessionRecord,
): Promise<StoredReadResult> {
  const store = host.threads
  if (!store) return { ok: true, thread: null }
  let thread: StoredThread | null
  try {
    thread = await store.load(record.id)
  } catch (error) {
    host.log(
      'warn',
      `Could not read the thread of session ${record.id}: ${(error as Error).message}`,
    )
    return { ok: false, error }
  }
  if (!thread) return { ok: true, thread: null }
  const entries = sanitizePositioned(thread.entries)
  const setAside = sanitizePositioned(thread.setAside)
  const sanitized =
    entries === thread.entries && setAside === thread.setAside
      ? thread
      : { ...thread, entries, setAside }
  try {
    return { ok: true, thread: await host.hydrateStoredThread(record.id, sanitized) }
  } catch (error) {
    host.log(
      'warn',
      `Could not hydrate the thread of session ${record.id}: ${(error as Error).message}`,
    )
    return { ok: false, error }
  }
}

function remapEntry(
  entry: ThreadEntry,
  newId: string,
  idMap: ReadonlyMap<string, string>,
  live: Live,
): ThreadEntry {
  if ('after' in entry) {
    const prevAfter = entry.after
    const nextAfter =
      prevAfter === null || prevAfter === undefined
        ? agentEntryBefore(live.thread)
        : (idMap.get(prevAfter) ??
          (prevAfter in live.thread.byId ? prevAfter : agentEntryBefore(live.thread)))
    if (newId === entry.id && nextAfter === prevAfter) return entry
    return { ...entry, id: newId, after: nextAfter } as ThreadEntry
  }
  return newId === entry.id ? entry : ({ ...entry, id: newId } as ThreadEntry)
}

function remapMapKeys<V>(map: Map<string, V>, idMap: ReadonlyMap<string, string>): void {
  if (map.size === 0) return
  const entries = [...map.entries()]
  map.clear()
  for (const [key, value] of entries) map.set(idMap.get(key) ?? key, value)
}

function remapMapValues(map: Map<string, string>, idMap: ReadonlyMap<string, string>): void {
  for (const [key, value] of map.entries()) {
    const next = idMap.get(value)
    if (next !== undefined && next !== value) map.set(key, next)
  }
}

function remapSetValues(set: Set<string>, idMap: ReadonlyMap<string, string>): void {
  if (set.size === 0) return
  const values = [...set]
  set.clear()
  for (const value of values) set.add(idMap.get(value) ?? value)
}

/** Updates all surviving entry-ID references on `live` after re-indexing in-memory entries. */
function remapLiveEntryRefs(live: Live, idMap: ReadonlyMap<string, string>): void {
  if (idMap.size === 0) return
  remapMapValues(live.origins, idMap)
  remapMapKeys(live.originsAnswered, idMap)
  remapMapKeys(live.appsAnswered, idMap)
  remapMapKeys(live.asksAnswered, idMap)
  remapMapKeys(live.waitingSince, idMap)
  remapMapKeys(live.lateLoads, idMap)
  remapSetValues(live.lateCards, idMap)
  live.signInNotices = live.signInNotices.map((id) => idMap.get(id) ?? id)
  if (live.cutNoticeId !== null) live.cutNoticeId = idMap.get(live.cutNoticeId) ?? live.cutNoticeId
  if (live.restartLine) {
    live.restartLine = {
      ...live.restartLine,
      id: idMap.get(live.restartLine.id) ?? live.restartLine.id,
    }
  }
  if (live.scope.planId !== null)
    live.scope.planId = idMap.get(live.scope.planId) ?? live.scope.planId
  remapMapKeys(live.scope.thoughts, idMap)
  remapMapKeys(live.scope.thoughtStarts, idMap)
  remapMapValues(live.scope.messages, idMap)
  remapMapValues(live.scope.tools, idMap)
  remapMapValues(live.scope.compactions, idMap)
  remapMapValues(live.scope.sessionMessages, idMap)
  remapMapValues(live.scope.plans, idMap)
  remapSetValues(live.scope.claimed, idMap)
  if (live.record.rewound) {
    const mapped = idMap.get(live.record.rewound.entryId)
    if (mapped) live.record.rewound = { ...live.record.rewound, entryId: mapped }
  }
  if (live.record.carry) {
    const mapped = idMap.get(live.record.carry.entryId)
    if (mapped) live.record.carry = { ...live.record.carry, entryId: mapped }
  }
  if (live.record.earlier) {
    for (const item of live.record.earlier) {
      const mapped = idMap.get(item.endedAt)
      if (mapped) item.endedAt = mapped
    }
  }
  if (live.thread.session.background) {
    live.thread.session.background = live.thread.session.background.map((task) => {
      if (!task.entryId) return task
      const mapped = idMap.get(task.entryId)
      return mapped ? { ...task, entryId: mapped } : task
    })
  }
}

function pushClientResync(host: StoredRecoveryHost, live: Live): void {
  live.queue.push(
    { op: 'thread.reset' },
    ...live.thread.order.map((id) => ({ op: 'entry.add' as const, entry: live.thread.byId[id]! })),
  )
  host.scheduleFlush(live)
}

/** Surfaces a deduplicated error notice + attention alert when the thread cannot be saved yet. */
export function reportThreadSaveBlocked(host: StoredRecoveryHost, live: Live): void {
  if (
    host.isStopped() ||
    live.closing ||
    live.removing ||
    !host.isLiveCurrent(live) ||
    live.saveBlockedNoticed
  ) {
    return
  }
  live.saveBlockedNoticed = true
  const id = host.nextId(live)
  live.saveBlockedNoticeId = id
  const title = t('notice.threadNotSaved.title')
  const description = t('notice.threadNotSaved.description')
  host.emit(live, [
    {
      op: 'entry.add',
      entry: {
        kind: 'notice',
        id,
        severity: 'error',
        title,
        description,
        after: agentEntryBefore(live.thread),
      },
    },
  ])
  host.attention(live.id, 'error', host.titleOf(live), title)
}

/**
 * Loads `stored` into `live` and appends any in-memory entries after it with fresh non-colliding
 * IDs and positions, remapping surviving live ID maps and omitting the transient save-blocked notice.
 */
export function mergeRecoveredStoredThread(
  host: StoredRecoveryHost,
  live: Live,
  stored: StoredThread | null,
): boolean {
  const hasStoredRows = stored !== null && (stored.entries.length > 0 || stored.setAside.length > 0)
  const prevOrder = [...live.thread.order]
  const prevById = { ...live.thread.byId }
  const prevBlobs = new Map(live.blobs)
  const prevConfig = live.thread.session.config
  const prevCommands = live.thread.session.commands
  const noticeId = live.saveBlockedNoticeId ?? null
  const extraEntries: ThreadEntry[] = []
  for (const id of prevOrder) {
    if (id === noticeId) continue
    const entry = prevById[id]
    if (entry) extraEntries.push(entry)
  }

  if (hasStoredRows && stored !== null) {
    live.positions.clear()
    live.nextPos = 0
    live.counter = 0
    live.dirty = new Set()
    live.rewrite = false
    live.cutAt = null
    live.setAside = null
    live.setAsideDirty = false
    live.emptyReplay = false

    host.fill(live, stored)
    if (live.connection !== null && prevConfig.length > 0) {
      live.thread.session.config = prevConfig
      live.thread.session.commands = prevCommands
    }
    for (const [hash, blob] of prevBlobs) {
      if (!live.blobs.has(hash)) live.blobs.set(hash, blob)
    }

    const idMap = new Map<string, string>()
    for (const entry of extraEntries) {
      const collides = entry.id in live.thread.byId || live.positions.has(entry.id)
      const newId = collides ? host.nextId(live) : entry.id
      if (!collides) live.counter = Math.max(live.counter, idNumber(newId))
      idMap.set(entry.id, newId)
      const merged = remapEntry(entry, newId, idMap, live)
      live.thread.order.push(newId)
      live.thread.byId[newId] = merged
      live.positions.set(newId, live.nextPos++)
      live.dirty.add(newId)
    }
    remapLiveEntryRefs(live, idMap)

    live.unloadedStored = false
    live.unloadedStoredRetry = false
    live.unloadedRecoveryDeferred = false
    live.saveBlockedNoticed = false
    live.saveBlockedNoticeId = null
    live.writeFailures = 0
    live.retryAt = 0
    live.sessionDirty = true
    pushClientResync(host, live)
    return true
  }

  if (noticeId !== null && noticeId in live.thread.byId) {
    live.thread.order = []
    live.thread.byId = {}
    live.positions.clear()
    live.nextPos = 0
    live.dirty = new Set()
    const idMap = new Map<string, string>()
    for (const entry of extraEntries) {
      idMap.set(entry.id, entry.id)
      const kept = remapEntry(entry, entry.id, idMap, live)
      live.thread.order.push(entry.id)
      live.thread.byId[entry.id] = kept
      live.positions.set(entry.id, live.nextPos++)
      live.dirty.add(entry.id)
    }
    pushClientResync(host, live)
  }

  const hadRetry = live.unloadedStoredRetry === true || noticeId !== null
  // Keep `unloadedStored = true` (and `writeFailures`) until the first `expectEmpty` write confirms SQLite is empty.
  live.unloadedStoredRetry = false
  live.unloadedRecoveryDeferred = false
  live.saveBlockedNoticed = false
  live.saveBlockedNoticeId = null
  live.retryAt = 0
  if (hadRetry || extraEntries.length > 0) live.sessionDirty = true
  return false
}

/**
 * Attempts to recover whatever thread is on disk for `live` regardless of head. When `requireIdle`
 * is set, refuses to read or merge while a turn, replay, permission, or background tool is active
 * (checked both before and after the async read).
 */
export async function recoverStoredThread(
  host: StoredRecoveryHost,
  live: Live,
  options?: { carryIfRenewed?: boolean; requireIdle?: boolean; allowClosing?: boolean },
): Promise<StoredRecoveryOutcome> {
  if (
    options?.requireIdle &&
    !canMergeStoredRecovery(host, live, { allowClosing: options.allowClosing })
  ) {
    live.unloadedRecoveryDeferred = true
    if (!host.isStopped() && !live.closing) host.scheduleCheckpoint(live)
    return 'deferred'
  }
  const read = await readStoredThreadAnyHead(host, live.record)
  if (!host.isLiveCurrent(live) || live.removing || (!options?.allowClosing && live.closing)) {
    return 'aborted'
  }
  if (!read.ok) {
    live.unloadedStored = true
    live.unloadedStoredRetry = true
    live.unloadedRecoveryDeferred = false
    live.sessionDirty = true
    live.writeFailures++
    const wait = Math.min(host.checkpointMs * 2 ** live.writeFailures, host.maxRetryMs)
    live.retryAt = host.now() + wait
    reportThreadSaveBlocked(host, live)
    if (!host.isStopped() && !live.closing) host.scheduleCheckpoint(live)
    return 'failed'
  }
  if (
    options?.requireIdle &&
    !canMergeStoredRecovery(host, live, { allowClosing: options.allowClosing })
  ) {
    live.unloadedRecoveryDeferred = true
    if (!host.isStopped() && !live.closing) host.scheduleCheckpoint(live)
    return 'deferred'
  }
  const recovered = mergeRecoveredStoredThread(host, live, read.thread)
  if (
    recovered &&
    options?.carryIfRenewed &&
    !live.record.carry &&
    live.thread.order.some((id) => live.thread.byId[id]?.kind === 'user')
  ) {
    live.record.carry = { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
    host.save(live)
  }
  return recovered ? 'recovered' : 'empty'
}

/** Coalesced background retry of `recoverStoredThread` triggered from periodic checkpoints. */
export function retryRecoverStoredThread(host: StoredRecoveryHost, live: Live): void {
  if (live.unloadedRecovering) return
  if (!canMergeStoredRecovery(host, live)) {
    live.unloadedRecoveryDeferred = true
    if (!host.isStopped() && !live.closing) host.scheduleCheckpoint(live)
    return
  }
  live.unloadedRecovering = true
  live.unloadedRecoveryDeferred = false
  const run = recoverStoredThread(host, live, { requireIdle: true }).then(
    (result) => {
      live.unloadedRecovering = false
      if (live.unloadedRecoveryPromise === run) live.unloadedRecoveryPromise = null
      if (
        (result === 'recovered' || result === 'empty') &&
        host.isLiveCurrent(live) &&
        !host.isStopped() &&
        !live.closing
      ) {
        host.checkpoint(live)
        host.refreshRelease(live)
      }
    },
    () => {
      live.unloadedRecovering = false
      if (live.unloadedRecoveryPromise === run) live.unloadedRecoveryPromise = null
    },
  )
  live.unloadedRecoveryPromise = run
}

/** Runs an immediate recovery retry once a busy session with a deferred retry becomes idle. */
export function triggerImmediateStoredRecoveryIfIdle(host: StoredRecoveryHost, live: Live): void {
  if (
    !live.unloadedStoredRetry ||
    !live.unloadedRecoveryDeferred ||
    live.unloadedRecovering ||
    host.isStopped() ||
    live.closing ||
    !canMergeStoredRecovery(host, live)
  ) {
    return
  }
  live.retryAt = 0
  retryRecoverStoredThread(host, live)
}

export function drainPendingCheckpoint(
  host: StoredRecoveryHost,
  live: Live,
  change: ThreadWrite,
  succeeded: boolean,
): void {
  live.inFlightWrites = Math.max(0, live.inFlightWrites - 1)
  if (change.expectEmpty) live.expectEmptyInFlight = false
  if (live.inFlightWrites !== 0 || !live.checkpointPending) return
  const pendingFinal = live.checkpointPendingFinal === true
  const pendingAfterShutdown = live.checkpointPendingAfterShutdown === true
  live.checkpointPending = false
  live.checkpointPendingFinal = false
  live.checkpointPendingAfterShutdown = false
  if (
    host.isLiveCurrent(live) &&
    (!host.isStopped() || (succeeded && pendingAfterShutdown)) &&
    !live.unloadedStoredRetry
  ) {
    host.checkpoint(live, {
      ...(pendingFinal ? { final: true } : {}),
      ...(pendingAfterShutdown ? { afterShutdown: true } : {}),
    })
  }
}

/** Handles an `expectEmpty` write conflict on an unloaded live session without overwriting disk. */
export function noteUnloadedWriteConflict(
  host: StoredRecoveryHost,
  live: Live,
  change: ThreadWrite,
): void {
  for (const { entry } of change.entries) live.dirty.add(entry.id)
  if (change.session) live.sessionDirty = true
  if (change.setAside !== undefined) live.setAsideDirty = true
  for (const blob of change.blobs ?? []) {
    if (!live.blobs.has(blob.hash)) live.blobs.set(blob.hash, blob)
  }
  live.unloadedStoredRetry = true
  live.sessionDirty = true
  live.writeFailures++
  const wait = Math.min(host.checkpointMs * 2 ** live.writeFailures, host.maxRetryMs)
  live.retryAt = host.now() + wait
  host.log(
    'warn',
    `Refusing to overwrite stored thread of session ${live.id} from an unloaded live session; retrying recovery in ${Math.round(wait / 1000)} s`,
  )
  if (!host.isLiveCurrent(live) || host.isStopped() || live.closing) return
  reportThreadSaveBlocked(host, live)
  host.scheduleCheckpoint(live)
}

/**
 * Waits for any in-flight `expectEmpty` writes and the final shutdown checkpoints deferred behind
 * them so the thread store does not close before tail entries are written.
 */
export async function settleShutdownWrites(lives: Iterable<Live>): Promise<void> {
  const tracked = new Set<Live>()
  for (const live of lives) {
    if (
      live.expectEmptyInFlight ||
      (live.checkpointPending && live.checkpointPendingAfterShutdown)
    ) {
      tracked.add(live)
    }
  }
  for (let pass = 0; pass < 4 && tracked.size > 0; pass++) {
    const pending: Promise<unknown>[] = []
    for (const live of tracked) {
      if (
        live.expectEmptyInFlight ||
        (live.checkpointPending && live.checkpointPendingAfterShutdown) ||
        live.inFlightWrites > 0
      ) {
        pending.push(live.lastWrite.catch(() => false))
      }
    }
    if (pending.length === 0) break
    await Promise.all(pending)
  }
}

export function clearDiskFullSource(
  fullSources: Set<string>,
  lives: ReadonlyMap<string, Live>,
  source: string,
  sessionId?: string,
): boolean {
  const hadFull = fullSources.delete(source)
  if (fullSources.size > 0) return false
  if (!hadFull && sessionId) {
    const live = lives.get(sessionId)
    if (live) live.fullNoticed = false
    return false
  }
  if (!hadFull) return false
  for (const live of lives.values()) live.fullNoticed = false
  return true
}

export function surfaceDiskFullNotice(
  host: StoredRecoveryHost,
  state: {
    lives: ReadonlyMap<string, Live>
    records: ReadonlyMap<string, SessionRecord>
    shown: ReadonlyMap<string, ReadonlySet<string>>
    inFront: (sessionId: string) => boolean
    title: (sessionId: string) => string | null | undefined
    agentName: (agentId: SessionRecord['agentId']) => string
    cooldownMs: number
    lastAttentionAt: number
  },
  sessionId?: string,
): number {
  const title = t('notice.diskFull.title')
  const description = t('notice.diskFull.description')
  const targets = pickDiskFullTargets(state.lives, state.inFront, sessionId)
  const notified: Live[] = []
  for (const live of targets) {
    if (live.fullNoticed) continue
    live.fullNoticed = true
    host.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: host.nextId(live),
          severity: 'error',
          title,
          description,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    notified.push(live)
  }
  const now = host.now()
  const canAttend = state.lastAttentionAt === 0 || now - state.lastAttentionAt >= state.cooldownMs
  if (!canAttend) return state.lastAttentionAt
  if (notified.length > 0) {
    const primary = notified[0]!
    host.attention(primary.id, 'error', host.titleOf(primary), title)
    return now
  }
  if (targets.length === 0) {
    const fallback = pickDiskFullFallbackRecord(state.records, state.shown, sessionId)
    if (fallback) {
      const label = state.title(fallback.id) ?? state.agentName(fallback.agentId)
      host.attention(fallback.id, 'error', label, title)
      return now
    }
  }
  return state.lastAttentionAt
}

export function pickDiskFullFallbackRecord(
  records: ReadonlyMap<string, SessionRecord>,
  shown: ReadonlyMap<string, ReadonlySet<string>>,
  sessionId?: string,
): SessionRecord | null {
  if (sessionId) {
    const record = records.get(sessionId)
    return record && record.origin !== 'subagent' ? record : null
  }
  for (const ids of shown.values()) {
    for (const id of ids) {
      const record = records.get(id)
      if (record && record.origin !== 'subagent') return record
    }
  }
  let latest: SessionRecord | null = null
  for (const record of records.values()) {
    if (record.origin === 'subagent') continue
    if (!latest || record.updatedAt > latest.updatedAt) latest = record
  }
  return latest
}

export function pickDiskFullTargets(
  lives: ReadonlyMap<string, Live>,
  inFront: (sessionId: string) => boolean,
  sessionId?: string,
): Live[] {
  if (sessionId) {
    const live = lives.get(sessionId)
    return live && !live.prepared && !live.closing ? [live] : []
  }
  const candidates = [...lives.values()].filter(
    (live) => !live.prepared && !live.closing && live.record.origin !== 'subagent',
  )
  if (candidates.length === 0) return []
  const active = candidates.filter(
    (live) => inFront(live.id) || (live.turn !== null && !live.turn.ended),
  )
  if (active.length > 0) return active
  candidates.sort((a, b) => b.record.updatedAt - a.record.updatedAt)
  return [candidates[0]!]
}
