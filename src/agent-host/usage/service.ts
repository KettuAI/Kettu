// The usage worker's work, apart from the worker itself so tests can run it in their own thread.
// Requests are answered in order; a scan runs in the background, so queries keep being answered
// while the logs are read.

import { harnessOf } from '@shared/agents'
import type { AgentId } from '@shared/thread'
import type { ScanProgress } from '@shared/usage'
import { startWalFolding, type WalFoldingOptions } from '../wal'
import { UsageDb } from './db'
import { FailedReads } from './failed-reads'
import { LogFolders, withLogFolders } from './log-folders'
import { releasePeerLogs } from './log-owners'
import type { LogReader, ScanContext } from './model'
import type { ScanRequest, ScanResult, UsageReply, UsageRequest } from './protocol'

/** How often progress notices go out while a scan writes. */
export const NOTICE_MS = 200
/**
 * How often change notices do. Each has an open usage page read its figures again, which takes
 * the worker 100-200 ms on a year of logs, so more often would slow the scan it reports on.
 */
export const CHANGE_MS = 1000
/** How many sessions are settled at a time, so queries are answered in between. */
const SETTLE_SESSIONS = 40

export interface ScanOutcome {
  results: ScanResult[]
  cancelled: boolean
}

export interface UsageReclaimOptions {
  /** Delay after startup before checking whether freelist pages should be reclaimed. */
  startDelayMs?: number
  /** Rest between bounded incremental_vacuum slices so worker queries stay responsive. */
  sliceRestMs?: number
  /** Maximum pages moved per incremental_vacuum slice. */
  pagesPerSlice?: number
  /** Called once a reclaim pass finishes (or finds nothing to reclaim); for tests. */
  onIdle?: () => void
}

const DEFAULT_RECLAIM_START_DELAY_MS = 5_000
const DEFAULT_RECLAIM_SLICE_REST_MS = 50
const DEFAULT_RECLAIM_PAGES_PER_SLICE = 500

/**
 * Calls `run` at most once per `ms`, the last call coming through. `later` is for a caller that
 * goes on for a while and flushes at its end: it waits `ms` even for the first call.
 */
function throttle(run: () => void, ms: number): { call(later?: boolean): void; flush(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null
  let last = 0
  const fire = (): void => {
    timer = null
    last = Date.now()
    run()
  }
  return {
    call(later = false) {
      if (timer) return
      const wait = later ? ms : last + ms - Date.now()
      if (wait <= 0) fire()
      else timer = setTimeout(fire, wait)
    },
    flush() {
      if (!timer) return
      clearTimeout(timer)
      fire()
    },
  }
}

/** How many messages of the readers are remembered. */
const MOST_SAID = 2_000

export function startUsageService(
  file: string,
  readers: readonly LogReader[],
  reply: (message: UsageReply) => void,
  now?: () => number,
  reclaimOptions?: UsageReclaimOptions,
  walFolding?: WalFoldingOptions,
): (request: UsageRequest) => void {
  const log = (level: 'info' | 'warn' | 'error', message: string): void =>
    reply({ type: 'log', level, message })
  let db: UsageDb | null = null
  try {
    db = UsageDb.open(file, log, now)
    reply({ type: 'ready', status: db.open ? db.status : 'newer' })
  } catch (error) {
    log('error', `Could not open the usage database: ${(error as Error).message}`)
    reply({ type: 'ready', status: 'unavailable' })
  }

  const changed = throttle(() => reply({ type: 'changed' }), CHANGE_MS)
  let progress: ScanProgress | null = null
  const progressed = throttle(() => reply({ type: 'progress', progress }), NOTICE_MS)
  let scanning: AbortController | null = null
  // What reading the logs said, so that the scans after it do not say it again.
  const said = new Set<string>()
  const logOnce: typeof log = (level, message) => {
    if (said.has(message)) return
    if (said.size >= MOST_SAID) said.clear()
    said.add(message)
    log(level, message)
  }
  const failedPeerLogs = new FailedReads()
  // Scans run one after another; a request during one waits for it.
  let queue: Promise<unknown> = Promise.resolve()
  const readerCache = new Map<AgentId, LogReader>(readers.map((reader) => [reader.agentId, reader]))
  const logFolders = new Map<AgentId, LogFolders>()

  const reclaimStartDelayMs = reclaimOptions?.startDelayMs ?? DEFAULT_RECLAIM_START_DELAY_MS
  const reclaimSliceRestMs = reclaimOptions?.sliceRestMs ?? DEFAULT_RECLAIM_SLICE_REST_MS
  const reclaimPagesPerSlice = reclaimOptions?.pagesPerSlice ?? DEFAULT_RECLAIM_PAGES_PER_SLICE
  let reclaimTimer: ReturnType<typeof setTimeout> | null = null
  let reclaimedSinceCheckpoint = false
  let closed = false

  function scheduleReclaim(delayMs: number): void {
    if (closed || !db || !db.open) return
    if (reclaimTimer) clearTimeout(reclaimTimer)
    reclaimTimer = setTimeout(stepReclaim, delayMs)
    reclaimTimer.unref()
  }

  function stepReclaim(): void {
    reclaimTimer = null
    if (closed || !db || !db.open) return
    // Defer reclamation while a log scan is actively writing; scan's finally block reschedules it.
    if (scanning) return
    try {
      const result = db.reclaim(reclaimPagesPerSlice)
      if (result.before > result.after) reclaimedSinceCheckpoint = true
      if (result.autoVacuum !== 2 || result.after === 0 || result.after >= result.before) {
        if (reclaimedSinceCheckpoint) {
          reclaimedSinceCheckpoint = false
          db.checkpointPassive()
        }
        reclaimOptions?.onIdle?.()
        return
      }
      scheduleReclaim(reclaimSliceRestMs)
    } catch (error) {
      reclaimedSinceCheckpoint = false
      log('warn', `Could not reclaim usage database pages: ${(error as Error).message}`)
    }
  }

  if (db?.open) scheduleReclaim(reclaimStartDelayMs)
  const opened = db
  const stopWalFolding = opened?.open
    ? startWalFolding({ 'usage database': (minBytes) => opened.foldWal(minBytes) }, log, walFolding)
    : null

  function resolveReader(agentId: AgentId): LogReader | null {
    const cached = readerCache.get(agentId)
    if (cached) return cached
    const base = readers.find((reader) => reader.agentId === harnessOf(agentId))
    if (!base?.forAgent) return null
    const derived = base.forAgent(agentId)
    readerCache.set(agentId, derived)
    return derived
  }

  /** Fills in what the logs just read leave out; stops early when `signal` aborts. */
  async function settle(
    store: UsageDb,
    agents: readonly AgentId[],
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      for (const agentId of agents) if (store.settleHidden(agentId) > 0) changed.call(true)
      for (;;) {
        if (closed || signal?.aborted) return
        const { changed: rows, more } = store.settle(SETTLE_SESSIONS)
        if (rows > 0) changed.call(true)
        if (!more) return
        await new Promise((resolve) => setImmediate(resolve))
      }
    } catch (error) {
      log('warn', `Working out what the logs leave out failed: ${(error as Error).message}`)
    }
  }

  async function scan(store: UsageDb, request: ScanRequest): Promise<ScanOutcome> {
    const controller = new AbortController()
    scanning = controller
    progress = { files: 0, bytes: 0, doneFiles: 0, doneBytes: 0 }
    progressed.call()
    // Right after another scan too: the menu bar panel reads its figures again when one ends.
    progressed.flush()
    const results: ScanResult[] = []
    let cancelled = false
    // All of them first, since a scan that is cancelled does not get to every agent.
    for (const agentId of request.agents) {
      let folders = logFolders.get(agentId)
      if (!folders) logFolders.set(agentId, (folders = new LogFolders(request.platform)))
      folders.refresh(request.changed?.[agentId])
    }
    try {
      try {
        const released = await releasePeerLogs(
          store,
          request,
          resolveReader,
          {
            signal: controller.signal,
            log: logOnce,
          },
          failedPeerLogs,
          logFolders,
        )
        if (released > 0) changed.call(true)
      } catch (error) {
        if (controller.signal.aborted) return { results, cancelled: true }
        log('warn', `Checking who owns shared logs failed: ${(error as Error).message}`)
      }
      const ignoreCursors = new Set(request.ignoreCursors ?? [])
      for (const agentId of request.agents) {
        const reader = resolveReader(agentId)
        if (!reader) continue
        const extraPaths = request.extraPaths?.[agentId]
        const excludePaths = request.excludePaths?.[agentId]
        const peerPaths = request.peerPaths?.[agentId]
        const ignoreCursor = ignoreCursors.has(agentId)
        const context: ScanContext = {
          env: request.envs[agentId] ?? {},
          home: request.home,
          platform: request.platform,
          signal: controller.signal,
          ...(extraPaths && extraPaths.length > 0 ? { extraPaths } : {}),
          ...(excludePaths && excludePaths.length > 0 ? { excludePaths } : {}),
          ...(peerPaths && peerPaths.length > 0 ? { peerPaths } : {}),
          cursor: (id) => (ignoreCursor ? null : store.cursor(id)),
          commit: (rows, cursor, totals) => {
            if (store.write(rows, cursor, totals) > 0) changed.call(true)
          },
          plan: (files, bytes) => {
            progress!.files += files
            progress!.bytes += bytes
            progressed.call()
          },
          done: (bytes) => {
            progress!.doneFiles++
            progress!.doneBytes += bytes
            progressed.call()
          },
          log: (level, message) => logOnce(level, `${agentId}: ${message}`),
        }
        try {
          const found = await withLogFolders(logFolders.get(agentId), () => reader.scan(context))
          results.push({ agentId, found, error: null })
        } catch (error) {
          if (controller.signal.aborted) {
            cancelled = true
            break
          }
          const message = (error as Error)?.message ?? String(error)
          logOnce('warn', `Reading ${agentId}'s logs failed: ${message}`)
          results.push({ agentId, found: null, error: message })
        }
      }
      await settle(store, request.agents, controller.signal)
    } finally {
      scanning = null
      progress = null
      changed.flush()
      progressed.call()
      progressed.flush()
      if (!closed) scheduleReclaim(reclaimSliceRestMs)
    }
    return { results, cancelled }
  }

  return (request) => {
    const answer = (run: () => unknown): void => {
      try {
        reply({ type: 'result', id: request.id, value: run() })
      } catch (error) {
        reply({ type: 'error', id: request.id, message: (error as Error).message })
      }
    }
    if (request.op === 'cancel') {
      scanning?.abort()
      answer(() => null)
      return
    }
    if (!db || !db.open) {
      if (request.op === 'close' || request.op === 'shrinkMemory') {
        answer(() => null)
        return
      }
      reply({ type: 'error', id: request.id, message: 'The usage database is not open' })
      return
    }
    const store = db
    switch (request.op) {
      case 'scan':
      case 'removeLogs': {
        // Both wait for the scan in progress, so a re-import never races the reader it resets.
        const run =
          request.op === 'scan'
            ? () => scan(store, request)
            : async () => {
                store.removeLogs(request.agentId, request.includeAdded)
                said.clear()
                // Reset cached reader state (such as Codex deferred rollouts) before re-import.
                const base = readers.find((reader) => reader.agentId === harnessOf(request.agentId))
                if (request.agentId !== base?.agentId) readerCache.delete(request.agentId)
                else if (base?.forAgent) {
                  readerCache.set(request.agentId, base.forAgent(request.agentId))
                }
                changed.call()
                scheduleReclaim(reclaimSliceRestMs)
                return null
              }
        queue = queue.then(run, run).then(
          (value) => reply({ type: 'result', id: request.id, value }),
          (error: unknown) =>
            reply({ type: 'error', id: request.id, message: (error as Error).message }),
        )
        return
      }
      case 'write':
        answer(() => {
          const count = store.write(request.rows)
          if (count > 0) changed.call()
          return count
        })
        return
      case 'summary':
        answer(() =>
          store.summary(
            request.dayStarts,
            request.from,
            request.to,
            request.sources,
            request.clock,
            request.filter,
          ),
        )
        return
      case 'projects':
        answer(() => store.projects())
        return
      case 'buckets':
        answer(() => store.buckets(request.query))
        return
      case 'totals':
        answer(() => store.totals(request.from, request.to, request.sources))
        return
      case 'sessionTurnUsage':
        answer(() => store.sessionTurnUsage(request.sessionId, request.turnEntryIds))
        return
      case 'subagentTurnUsage':
        answer(() => store.subagentTurnUsage(request.agentId, request.acpSessionId))
        return
      case 'stats':
        answer(() => store.stats())
        return
      case 'clearRecord':
        answer(() => {
          store.clearRecord()
          queue = queue.then(() => settle(store, []))
          changed.call()
          scheduleReclaim(reclaimSliceRestMs)
          return null
        })
        return
      case 'shrinkMemory':
        answer(() => {
          store.shrinkMemory()
          return null
        })
        return
      case 'close':
        closed = true
        stopWalFolding?.()
        if (reclaimTimer) {
          clearTimeout(reclaimTimer)
          reclaimTimer = null
        }
        scanning?.abort()
        answer(() => {
          store.close()
          return null
        })
        return
    }
  }
}
